package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ops"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

const keysUsage = "Usage: pb-api keys generate -out <file> [-if-missing]\n       pb-api keys public [-out <file>] <pem>...\n"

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
	if len(args) > 0 && args[0] == "public" {
		return keysPublic(args[1:], stdout, stderr)
	}
	fmt.Fprint(stderr, keysUsage)
	return 2
}

// keysGenerate writes a new signing key, readable only by its owner, and
// prints the public key list pb-host and pb-assets verify tokens with. With
// -if-missing, a key already at -out is kept, and its list printed: what a
// deployment's first start runs every time.
func keysGenerate(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("keys generate", flag.ContinueOnError)
	out := fs.String("out", "", "file to write the private key to (it must not exist)")
	ifMissing := fs.Bool("if-missing", false, "keep a key that is already at -out instead of failing")
	if !parseFlags(fs, args, keysUsage, stderr, func() bool { return *out != "" }) {
		return 2
	}
	if _, err := os.Stat(*out); *ifMissing && err == nil {
		fmt.Fprintf(stderr, "kept the signing key at %s\n", *out)
		return keysPublic([]string{*out}, stdout, stderr)
	}
	key, pemBytes, err := tokens.GenerateKey()
	if err == nil {
		err = ops.WritePrivate(*out, bytes.NewReader(pemBytes))
	}
	if err != nil {
		return fail(stderr, err)
	}
	fmt.Fprintf(stderr, "wrote the signing key to %s; set %s to it.\n%sThe public key list for pb-host and pb-assets:\n",
		*out, config.EnvSigningKeyFile, rotation)
	data, _ := json.Marshal([]tokens.PublicKey{tokens.NewSigner(key).PublicKey()})
	fmt.Fprintln(stdout, string(data))
	return 0
}

// keysPublic prints the public key list of private key files, each readable
// by its owner only, for verifiers' key files and -publish-keys, or writes it
// to -out: replaced in one step, since pb-host and pb-assets reload it when it changes.
func keysPublic(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("keys public", flag.ContinueOnError)
	out := fs.String("out", "", "file to write the list to, readable by everyone, instead of printing it")
	fs.SetOutput(stderr)
	if err := fs.Parse(args); err != nil || fs.NArg() == 0 {
		fmt.Fprint(stderr, keysUsage)
		return 2
	}
	var list []tokens.PublicKey
	for _, file := range fs.Args() {
		key, err := readPrivateKey(file)
		if err != nil {
			fmt.Fprintf(stderr, "%s: %v\n", file, err)
			return 1
		}
		list = append(list, tokens.NewSigner(key).PublicKey())
	}
	data, _ := json.Marshal(list)
	if _, err := tokens.ParseKeyList(data); err != nil {
		return fail(stderr, err)
	}
	data = append(data, '\n')
	if *out == "" {
		_, _ = stdout.Write(data)
		return 0
	}
	if err := writeReplacing(*out, data); err != nil {
		return fail(stderr, err)
	}
	fmt.Fprintf(stderr, "wrote the public key list to %s\n", *out)
	return 0
}

// writeReplacing writes data to path, readable by everyone, through a
// temporary file renamed over it, so a reader sees the old file or the new.
func writeReplacing(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(data)
	if err == nil {
		err = tmp.Chmod(0o644)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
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
