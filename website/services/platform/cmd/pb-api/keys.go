package main

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

const keysUsage = "Usage: pb-api keys generate -out <file>\n       pb-api keys public <pem>...\n"

// rotation is the key rotation procedure, printed when a key is generated.
const rotation = `To rotate to this key (see OPERATIONS.md):
  1. Add its public key to pb-host's and pb-assets' deploy key files; after 30 s, check that
     pb_host_deploy_keys and pb_assets_deploy_keys count it.
  2. Point ` + config.EnvSigningKeyFile + ` at it, put the old key's public key (pb-api keys public old.pem)
     in -publish-keys, and restart pb-api.
  3. After at least 16 minutes, remove the old key from the verifiers' files and -publish-keys, and delete it.
`

// keys writes a new signing key, or prints signing keys' public key list.
func keys(args []string, stdout, stderr io.Writer) int {
	if len(args) > 0 && args[0] == "generate" {
		return keysGenerate(args[1:], stdout, stderr)
	}
	if len(args) > 1 && args[0] == "public" {
		return keysPublic(args[1:], stdout, stderr)
	}
	fmt.Fprint(stderr, keysUsage)
	return 2
}

// keysGenerate writes a new signing key, readable only by its owner, and
// prints the public key list pb-host and pb-assets verify tokens with.
func keysGenerate(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("keys generate", flag.ContinueOnError)
	out := fs.String("out", "", "file to write the private key to (it must not exist)")
	if !parseFlags(fs, args, keysUsage, stderr, func() bool { return *out != "" }) {
		return 2
	}
	key, pemBytes, err := tokens.GenerateKey()
	if err == nil {
		err = writeNew(*out, pemBytes)
	}
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintf(stderr, "wrote the signing key to %s; set %s to it.\n%sThe public key list for pb-host and pb-assets:\n",
		*out, config.EnvSigningKeyFile, rotation)
	return printKeys(stdout, []tokens.PublicKey{tokens.NewSigner(key).PublicKey()})
}

// writeNew writes data to a new file only its owner can read.
func writeNew(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}

// keysPublic prints the public key list of private key files, each readable
// by its owner only, for verifiers' key files and -publish-keys.
func keysPublic(files []string, stdout, stderr io.Writer) int {
	var list []tokens.PublicKey
	for _, file := range files {
		key, err := readPrivateKey(file)
		if err != nil {
			fmt.Fprintf(stderr, "%s: %v\n", file, err)
			return 1
		}
		list = append(list, tokens.NewSigner(key).PublicKey())
	}
	data, _ := json.Marshal(list)
	if _, err := tokens.ParseKeyList(data); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return printKeys(stdout, list)
}

func readPrivateKey(file string) (ed25519.PrivateKey, error) {
	info, err := os.Stat(file)
	if err != nil {
		return nil, err
	}
	if info.Mode().Perm()&0o077 != 0 {
		return nil, errors.New("a signing key must be readable by its owner only (chmod 600)")
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	return tokens.ParsePrivateKey(data)
}

func printKeys(stdout io.Writer, list []tokens.PublicKey) int {
	data, _ := json.Marshal(list)
	fmt.Fprintln(stdout, string(data))
	return 0
}

// logSigningKeys says which key signs tokens and which others /deploy-keys
// lists; never the keys themselves.
func logSigningKeys(log *slog.Logger, cfg *config.Config) {
	published := make([]string, len(cfg.PublishKeys))
	for i, k := range cfg.PublishKeys {
		published[i] = k.Kid
	}
	if cfg.SigningKey == nil {
		log.Info("deploy and upload tokens are off: set "+config.EnvSigningKeyFile+" (see pb-api keys generate)",
			"publishing", published)
		return
	}
	log.Info(fmt.Sprintf("signing with kid=%s, publishing kids=%v", tokens.NewSigner(cfg.SigningKey).Kid(), published))
}
