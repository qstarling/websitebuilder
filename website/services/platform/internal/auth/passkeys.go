package auth

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/protocol/webauthncose"
	"github.com/go-webauthn/webauthn/webauthn"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// Ceremony kinds, so a ceremony begun for one purpose cannot finish another.
const (
	CeremonyRegister   = "register"
	CeremonyAddPasskey = "add-passkey"
	CeremonyLogin      = "login"
	CeremonyReauth     = "reauth"
)

// CeremonyTTL is how long a ceremony may take between begin and finish.
const CeremonyTTL = 5 * time.Minute

// HandleSize is the length of a user's WebAuthn user handle.
const HandleSize = 64

// Errors from finishing a ceremony. ErrCeremony covers every way a
// response can fail to verify; the caller answers all of them the same.
var (
	ErrCeremony         = errors.New("auth: the passkey ceremony failed")
	ErrDuplicatePasskey = errors.New("auth: that passkey is already registered")
)

// PasskeyConfig is the relying party.
type PasskeyConfig struct {
	RPID   string
	RPName string
	// Origins are the exact origins a ceremony's clientDataJSON may name.
	Origins []string
}

// Passkeys runs WebAuthn ceremonies: attestation none, discoverable
// credentials, user verification required, ES256, EdDSA or RS256, and no
// cross-origin iframes.
type Passkeys struct {
	wa  *webauthn.WebAuthn
	Now func() time.Time
}

// NewPasskeys configures the relying party.
func NewPasskeys(cfg PasskeyConfig) (*Passkeys, error) {
	wa, err := webauthn.New(&webauthn.Config{
		RPID:          cfg.RPID,
		RPDisplayName: cfg.RPName,
		RPOrigins:     cfg.Origins,
		// No RPTopOrigins and no cross-origin use: a ceremony run in a
		// cross-origin iframe (crossOrigin true, or a topOrigin) is refused.
		RPAllowCrossOrigin:    false,
		AttestationPreference: protocol.PreferNoAttestation,
		AuthenticatorSelection: protocol.AuthenticatorSelection{
			RequireResidentKey: protocol.ResidentKeyRequired(),
			ResidentKey:        protocol.ResidentKeyRequirementRequired,
			UserVerification:   protocol.VerificationRequired,
		},
		Timeouts: webauthn.TimeoutsConfig{
			Login:        webauthn.TimeoutConfig{Enforce: true, Timeout: CeremonyTTL, TimeoutUVD: CeremonyTTL},
			Registration: webauthn.TimeoutConfig{Enforce: true, Timeout: CeremonyTTL, TimeoutUVD: CeremonyTTL},
		},
	})
	if err != nil {
		return nil, err
	}
	return &Passkeys{wa: wa}, nil
}

func (p *Passkeys) now() time.Time {
	if p.Now != nil {
		return store.Time(p.Now())
	}
	return store.Now()
}

// credentialParams are the algorithms offered, in order of preference.
var credentialParams = []protocol.CredentialParameter{
	{Type: protocol.PublicKeyCredentialType, Algorithm: webauthncose.AlgES256},
	{Type: protocol.PublicKeyCredentialType, Algorithm: webauthncose.AlgEdDSA},
	{Type: protocol.PublicKeyCredentialType, Algorithm: webauthncose.AlgRS256},
}

// webauthnUser adapts a user and their credentials to go-webauthn.
type webauthnUser struct {
	user  store.User
	creds []store.Credential
}

func (u webauthnUser) WebAuthnID() []byte          { return u.user.WebAuthnHandle }
func (u webauthnUser) WebAuthnName() string        { return u.user.Username }
func (u webauthnUser) WebAuthnDisplayName() string { return u.user.DisplayName }

func (u webauthnUser) WebAuthnCredentials() []webauthn.Credential {
	out := make([]webauthn.Credential, len(u.creds))
	for i, c := range u.creds {
		transports := make([]protocol.AuthenticatorTransport, len(c.Transports))
		for j, t := range c.Transports {
			transports[j] = protocol.AuthenticatorTransport(t)
		}
		out[i] = webauthn.Credential{
			ID: c.ID, PublicKey: c.PublicKey, AttestationFormat: c.AttestationFmt, Transport: transports,
			Flags: webauthn.CredentialFlags{
				UserPresent: true, UserVerified: true, BackupEligible: c.BackupEligible, BackupState: c.BackupState,
			},
			Authenticator: webauthn.Authenticator{AAGUID: c.AAGUID, SignCount: c.SignCount},
		}
	}
	return out
}

// Ceremony is what a begin returns: the ceremony's ID, which the client
// sends back with its response, and the options for navigator.credentials.
type Ceremony struct {
	ID      string `json:"ceremonyId"`
	Options any    `json:"options"`
}

// ceremonyData is what the database keeps between begin and finish.
type ceremonyData struct {
	Session webauthn.SessionData `json:"session"`
	// Pending is the account a registration will create.
	Pending *PendingUser `json:"pending,omitempty"`
}

// PendingUser is an account being registered.
type PendingUser struct {
	ID          string `json:"id"`
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
	Handle      []byte `json:"handle"`
	InviteHash  []byte `json:"inviteHash,omitempty"`
}

func (p *Passkeys) save(ctx context.Context, q store.Queries, kind, userID, ip string, data ceremonyData, options any) (Ceremony, error) {
	raw, err := json.Marshal(data)
	if err != nil {
		return Ceremony{}, err
	}
	c := store.Ceremony{
		ID: store.NewID(store.PrefixCeremony), Kind: kind, UserID: userID, SessionData: raw, IP: ip,
		ExpiresAt: p.now().Add(CeremonyTTL),
	}
	if err := q.CreateCeremony(ctx, c); err != nil {
		return Ceremony{}, err
	}
	return Ceremony{ID: c.ID, Options: options}, nil
}

// take removes a ceremony and checks its kind and age. Any problem is ErrCeremony.
func (p *Passkeys) take(ctx context.Context, q store.Queries, id, kind string) (store.Ceremony, ceremonyData, error) {
	if !store.IsID(store.PrefixCeremony, id) {
		return store.Ceremony{}, ceremonyData{}, ErrCeremony
	}
	c, err := q.TakeCeremony(ctx, id)
	if errors.Is(err, store.ErrNotFound) {
		return c, ceremonyData{}, ErrCeremony
	}
	if err != nil {
		return c, ceremonyData{}, err
	}
	if c.Kind != kind || !p.now().Before(c.ExpiresAt) {
		return c, ceremonyData{}, ErrCeremony
	}
	var data ceremonyData
	if err := json.Unmarshal(c.SessionData, &data); err != nil {
		return c, ceremonyData{}, err
	}
	return c, data, nil
}

// BeginRegistration starts creating a passkey: for a new account (pending
// set, user empty) or for an existing one, whose passkeys are excluded.
func (p *Passkeys) BeginRegistration(ctx context.Context, q store.Queries, user store.User, existing []store.Credential,
	pending *PendingUser, ip string) (Ceremony, error) {
	kind := CeremonyAddPasskey
	if pending != nil {
		kind = CeremonyRegister
		user = store.User{ID: pending.ID, Username: pending.Username, DisplayName: pending.DisplayName, WebAuthnHandle: pending.Handle}
	}
	wu := webauthnUser{user: user, creds: existing}
	creation, session, err := p.wa.BeginRegistration(wu,
		webauthn.WithCredentialParameters(credentialParams),
		webauthn.WithExclusions(webauthn.Credentials(wu.WebAuthnCredentials()).CredentialDescriptors()),
	)
	if err != nil {
		return Ceremony{}, err
	}
	userID := user.ID
	if pending != nil {
		userID = "" // no user row yet
	}
	return p.save(ctx, q, kind, userID, ip, ceremonyData{Session: *session, Pending: pending}, creation)
}

// FinishRegistration verifies a registration response. For a new account it
// returns the pending user with the credential; for an existing account, the
// user must be the one the ceremony began for. The credential is not stored.
func (p *Passkeys) FinishRegistration(ctx context.Context, q store.Queries, ceremonyID string, response []byte,
	user *store.User) (store.Credential, *PendingUser, error) {
	kind := CeremonyRegister
	if user != nil {
		kind = CeremonyAddPasskey
	}
	c, data, err := p.take(ctx, q, ceremonyID, kind)
	if err != nil {
		return store.Credential{}, nil, err
	}
	var wu webauthnUser
	switch {
	case user != nil && c.UserID == user.ID:
		wu = webauthnUser{user: *user}
	case user == nil && data.Pending != nil:
		pu := data.Pending
		wu = webauthnUser{user: store.User{ID: pu.ID, Username: pu.Username, DisplayName: pu.DisplayName, WebAuthnHandle: pu.Handle}}
	default:
		return store.Credential{}, nil, ErrCeremony
	}
	parsed, err := protocol.ParseCredentialCreationResponseBytes(response)
	if err != nil {
		return store.Credential{}, nil, fmt.Errorf("%w: %w", ErrCeremony, err)
	}
	cred, err := p.wa.CreateCredential(wu, data.Session, parsed)
	if err != nil {
		return store.Credential{}, nil, fmt.Errorf("%w: %w", ErrCeremony, err)
	}
	if _, err := q.GetCredential(ctx, cred.ID); err == nil {
		return store.Credential{}, nil, ErrDuplicatePasskey
	} else if !errors.Is(err, store.ErrNotFound) {
		return store.Credential{}, nil, err
	}
	transports := make([]string, len(cred.Transport))
	for i, t := range cred.Transport {
		transports[i] = string(t)
	}
	return store.Credential{
		ID: cred.ID, UserID: wu.user.ID, PublicKey: cred.PublicKey, SignCount: cred.Authenticator.SignCount,
		AAGUID: cred.Authenticator.AAGUID, Transports: transports, BackupEligible: cred.Flags.BackupEligible,
		BackupState: cred.Flags.BackupState, AttestationFmt: cred.AttestationFormat, CreatedAt: p.now(),
	}, data.Pending, nil
}

// BeginLogin starts a discoverable login: the authenticator offers whichever
// passkey the person picks, and its user handle says whose it is.
func (p *Passkeys) BeginLogin(ctx context.Context, q store.Queries, ip string) (Ceremony, error) {
	assertion, session, err := p.wa.BeginDiscoverableLogin(webauthn.WithUserVerification(protocol.VerificationRequired))
	if err != nil {
		return Ceremony{}, err
	}
	return p.save(ctx, q, CeremonyLogin, "", ip, ceremonyData{Session: *session}, assertion)
}

// BeginReauth asks the signed-in user for one of their own passkeys.
func (p *Passkeys) BeginReauth(ctx context.Context, q store.Queries, user store.User, creds []store.Credential, ip string) (Ceremony, error) {
	assertion, session, err := p.wa.BeginLogin(webauthnUser{user: user, creds: creds},
		webauthn.WithUserVerification(protocol.VerificationRequired))
	if err != nil {
		return Ceremony{}, err
	}
	return p.save(ctx, q, CeremonyReauth, user.ID, ip, ceremonyData{Session: *session}, assertion)
}

// Assertion is a verified login or reauthentication.
type Assertion struct {
	User       store.User
	Credential store.Credential
	// CloneWarning is set when the signature counter went backwards: the
	// passkey may have been copied. It is logged, not refused, because synced
	// passkeys legitimately report 0.
	CloneWarning bool
}

// FinishLogin verifies a discoverable assertion and finds its user. A
// disabled user, an unknown passkey and a bad signature are all ErrCeremony.
func (p *Passkeys) FinishLogin(ctx context.Context, q store.Queries, ceremonyID string, response []byte) (Assertion, error) {
	_, data, err := p.take(ctx, q, ceremonyID, CeremonyLogin)
	if err != nil {
		return Assertion{}, err
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(response)
	if err != nil {
		return Assertion{}, fmt.Errorf("%w: %w", ErrCeremony, err)
	}
	var found webauthnUser
	handler := func(rawID, userHandle []byte) (webauthn.User, error) {
		u, err := q.GetUserByHandle(ctx, userHandle)
		if err != nil {
			return nil, err
		}
		if u.DisabledAt != nil {
			return nil, errors.New("the account is disabled")
		}
		creds, err := q.ListCredentials(ctx, u.ID)
		if err != nil {
			return nil, err
		}
		found = webauthnUser{user: u, creds: creds}
		return found, nil
	}
	_, cred, err := p.wa.ValidatePasskeyLogin(handler, data.Session, parsed)
	if err != nil {
		return Assertion{}, fmt.Errorf("%w: %w", ErrCeremony, err)
	}
	return assertionFor(found, cred)
}

// FinishReauth verifies an assertion by the user the reauthentication began for.
func (p *Passkeys) FinishReauth(ctx context.Context, q store.Queries, ceremonyID string, response []byte, user store.User) (Assertion, error) {
	c, data, err := p.take(ctx, q, ceremonyID, CeremonyReauth)
	if err != nil {
		return Assertion{}, err
	}
	if c.UserID != user.ID {
		return Assertion{}, ErrCeremony
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(response)
	if err != nil {
		return Assertion{}, fmt.Errorf("%w: %w", ErrCeremony, err)
	}
	creds, err := q.ListCredentials(ctx, user.ID)
	if err != nil {
		return Assertion{}, err
	}
	wu := webauthnUser{user: user, creds: creds}
	cred, err := p.wa.ValidateLogin(wu, data.Session, parsed)
	if err != nil {
		return Assertion{}, fmt.Errorf("%w: %w", ErrCeremony, err)
	}
	return assertionFor(wu, cred)
}

func assertionFor(u webauthnUser, cred *webauthn.Credential) (Assertion, error) {
	for _, c := range u.creds {
		if bytes.Equal(c.ID, cred.ID) {
			c.SignCount = cred.Authenticator.SignCount
			c.BackupState = cred.Flags.BackupState
			return Assertion{User: u.user, Credential: c, CloneWarning: cred.Authenticator.CloneWarning}, nil
		}
	}
	return Assertion{}, ErrCeremony
}

// NewHandle is a new random WebAuthn user handle.
func NewHandle() []byte {
	b := make([]byte, HandleSize)
	_, _ = rand.Read(b) // crypto/rand.Read never fails.
	return b
}
