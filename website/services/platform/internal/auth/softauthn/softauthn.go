// Package softauthn is a software WebAuthn authenticator for tests: it
// answers the options pb-api sends with the JSON a browser would send back,
// so tests run real registration and assertion ceremonies end to end. Its
// credentials are ES256 keys with "none" attestation and resident keys, and
// it verifies the user. Knobs let a test send what a broken or hostile
// client would.
package softauthn

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/fxamacker/cbor/v2"
)

// Authenticator holds credentials, like a platform authenticator with
// synced passkeys.
type Authenticator struct {
	// Origin is what clientDataJSON says the page's origin is.
	Origin string
	// CrossOrigin and TopOrigin describe a ceremony run in a cross-origin iframe.
	CrossOrigin bool
	TopOrigin   string
	// BackupEligible and BackupState are the BE and BS flags it reports.
	BackupEligible, BackupState bool
	// SkipUserVerification clears the UV flag.
	SkipUserVerification bool
	// Credentials, in the order they were created.
	Credentials []*Credential
}

// Credential is one passkey.
type Credential struct {
	ID         []byte
	RPID       string
	UserHandle []byte
	Key        *ecdsa.PrivateKey
	SignCount  uint32
}

// New returns an authenticator for pages at origin.
func New(origin string) *Authenticator { return &Authenticator{Origin: origin} }

var b64 = base64.RawURLEncoding

// creationOptions is the part of PublicKeyCredentialCreationOptions read here.
type creationOptions struct {
	PublicKey struct {
		Challenge string `json:"challenge"`
		RP        struct {
			ID string `json:"id"`
		} `json:"rp"`
		User struct {
			ID string `json:"id"`
		} `json:"user"`
		PubKeyCredParams []struct {
			Alg int `json:"alg"`
		} `json:"pubKeyCredParams"`
		ExcludeCredentials []struct {
			ID string `json:"id"`
		} `json:"excludeCredentials"`
	} `json:"publicKey"`
}

// Create makes a credential for the creation options (the server's
// {"publicKey": ...} JSON) and returns the registration response JSON.
func (a *Authenticator) Create(options []byte) ([]byte, error) {
	var opts creationOptions
	if err := json.Unmarshal(options, &opts); err != nil {
		return nil, err
	}
	pk := opts.PublicKey
	if !hasAlg(pk.PubKeyCredParams, -7) {
		return nil, errors.New("softauthn: ES256 not offered")
	}
	for _, ex := range pk.ExcludeCredentials {
		for _, c := range a.Credentials {
			if b64.EncodeToString(c.ID) == ex.ID {
				return nil, errors.New("softauthn: already registered (InvalidStateError)")
			}
		}
	}
	handle, err := b64.DecodeString(pk.User.ID)
	if err != nil {
		return nil, fmt.Errorf("softauthn: user.id: %w", err)
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	c := &Credential{ID: randomBytes(32), RPID: pk.RP.ID, UserHandle: handle, Key: key}
	return a.register(c, pk.Challenge)
}

// Reregister returns a registration response for an existing credential,
// as a client replaying a credential ID would.
func (a *Authenticator) Reregister(c *Credential, options []byte) ([]byte, error) {
	var opts creationOptions
	if err := json.Unmarshal(options, &opts); err != nil {
		return nil, err
	}
	return a.register(c, opts.PublicKey.Challenge)
}

func (a *Authenticator) register(c *Credential, challenge string) ([]byte, error) {
	clientData, err := a.clientData("webauthn.create", challenge)
	if err != nil {
		return nil, err
	}
	authData, err := a.authData(c, true)
	if err != nil {
		return nil, err
	}
	attObj, err := cbor.Marshal(map[string]any{"fmt": "none", "attStmt": map[string]any{}, "authData": authData})
	if err != nil {
		return nil, err
	}
	a.Credentials = append(a.Credentials, c)
	id := b64.EncodeToString(c.ID)
	return json.Marshal(map[string]any{
		"id": id, "rawId": id, "type": "public-key", "authenticatorAttachment": "platform",
		"clientExtensionResults": map[string]any{},
		"response": map[string]any{
			"clientDataJSON":    b64.EncodeToString(clientData),
			"attestationObject": b64.EncodeToString(attObj),
			"transports":        []string{"internal", "hybrid"},
		},
	})
}

// requestOptions is the part of PublicKeyCredentialRequestOptions read here.
type requestOptions struct {
	PublicKey struct {
		Challenge        string `json:"challenge"`
		RPID             string `json:"rpId"`
		AllowCredentials []struct {
			ID string `json:"id"`
		} `json:"allowCredentials"`
	} `json:"publicKey"`
}

// Get signs an assertion for the request options with the newest matching
// credential, and returns the response JSON.
func (a *Authenticator) Get(options []byte) ([]byte, error) {
	c, challenge, err := a.pick(options)
	if err != nil {
		return nil, err
	}
	return a.Assert(c, challenge)
}

// Challenge reads the challenge from request options.
func Challenge(options []byte) (string, error) {
	var opts requestOptions
	err := json.Unmarshal(options, &opts)
	return opts.PublicKey.Challenge, err
}

func (a *Authenticator) pick(options []byte) (*Credential, string, error) {
	var opts requestOptions
	if err := json.Unmarshal(options, &opts); err != nil {
		return nil, "", err
	}
	pk := opts.PublicKey
	for i := len(a.Credentials) - 1; i >= 0; i-- {
		c := a.Credentials[i]
		if c.RPID != pk.RPID {
			continue
		}
		if len(pk.AllowCredentials) == 0 {
			return c, pk.Challenge, nil
		}
		for _, allowed := range pk.AllowCredentials {
			if allowed.ID == b64.EncodeToString(c.ID) {
				return c, pk.Challenge, nil
			}
		}
	}
	return nil, "", errors.New("softauthn: no credential for this request (NotAllowedError)")
}

// Assert signs an assertion over challenge with c.
func (a *Authenticator) Assert(c *Credential, challenge string) ([]byte, error) {
	clientData, err := a.clientData("webauthn.get", challenge)
	if err != nil {
		return nil, err
	}
	c.SignCount++
	authData, err := a.authData(c, false)
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(clientData)
	signed := sha256.Sum256(append(bytes.Clone(authData), digest[:]...))
	sig, err := ecdsa.SignASN1(rand.Reader, c.Key, signed[:])
	if err != nil {
		return nil, err
	}
	id := b64.EncodeToString(c.ID)
	return json.Marshal(map[string]any{
		"id": id, "rawId": id, "type": "public-key", "authenticatorAttachment": "platform",
		"clientExtensionResults": map[string]any{},
		"response": map[string]any{
			"clientDataJSON":    b64.EncodeToString(clientData),
			"authenticatorData": b64.EncodeToString(authData),
			"signature":         b64.EncodeToString(sig),
			"userHandle":        b64.EncodeToString(c.UserHandle),
		},
	})
}

func (a *Authenticator) clientData(kind, challenge string) ([]byte, error) {
	data := map[string]any{"type": kind, "challenge": challenge, "origin": a.Origin, "crossOrigin": a.CrossOrigin}
	if a.TopOrigin != "" {
		data["topOrigin"] = a.TopOrigin
	}
	return json.Marshal(data)
}

// Authenticator data flags.
const (
	flagUP = 0x01
	flagUV = 0x04
	flagBE = 0x08
	flagBS = 0x10
	flagAT = 0x40
)

func (a *Authenticator) authData(c *Credential, attested bool) ([]byte, error) {
	rpHash := sha256.Sum256([]byte(c.RPID))
	flags := byte(flagUP)
	if !a.SkipUserVerification {
		flags |= flagUV
	}
	if a.BackupEligible {
		flags |= flagBE
	}
	if a.BackupState {
		flags |= flagBS
	}
	var b bytes.Buffer
	b.Write(rpHash[:])
	if attested {
		flags |= flagAT
	}
	b.WriteByte(flags)
	_ = binary.Write(&b, binary.BigEndian, c.SignCount)
	if !attested {
		return b.Bytes(), nil
	}
	b.Write(make([]byte, 16)) // AAGUID: zero, as with "none" attestation
	_ = binary.Write(&b, binary.BigEndian, uint16(len(c.ID)))
	b.Write(c.ID)
	key, err := coseKey(&c.Key.PublicKey)
	if err != nil {
		return nil, err
	}
	b.Write(key)
	return b.Bytes(), nil
}

// coseKey is an EC2 P-256 public key for ES256 in COSE_Key form (RFC 9053).
func coseKey(pub *ecdsa.PublicKey) ([]byte, error) {
	raw, err := pub.Bytes() // 0x04 || X || Y
	if err != nil {
		return nil, err
	}
	enc, err := cbor.CTAP2EncOptions().EncMode()
	if err != nil {
		return nil, err
	}
	return enc.Marshal(map[int]any{1: 2, 3: -7, -1: 1, -2: raw[1:33], -3: raw[33:65]})
}

func hasAlg(params []struct {
	Alg int `json:"alg"`
}, alg int) bool {
	for _, p := range params {
		if p.Alg == alg {
			return true
		}
	}
	return false
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}
