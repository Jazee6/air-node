// airnode-release 是发布工具（CI 与维护者使用，不随节点分发）：
//
//	airnode-release keygen -out signing.key       生成签名私钥（写入文件，0600），打印公钥
//	airnode-release manifest -version vX.Y.Z -out manifest.json FILE...
//	airnode-release sign manifest.json            用环境变量 AGENT_SIGNING_KEY 中的私钥签名，写入 manifest.json.sig
//	airnode-release verify manifest.json          用内嵌的公钥（trusted_keys.txt）验证签名
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"

	"github.com/Jazee6/air-node/agent/internal/release"
)

func main() {
	if err := run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func run(args []string, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: airnode-release keygen|manifest|sign|verify ...")
	}
	fs := flag.NewFlagSet(args[0], flag.ContinueOnError)
	fs.SetOutput(stderr)
	switch args[0] {
	case "keygen":
		out := fs.String("out", "", "file to write the private key to (must not exist)")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if *out == "" {
			return errors.New("-out is required")
		}
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return err
		}
		f, err := os.OpenFile(*out, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return err
		}
		if _, err := fmt.Fprintln(f, release.EncodePrivateKey(priv)); err != nil {
			f.Close()
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
		fmt.Fprintln(stdout, release.EncodePublicKey(pub))
		return nil
	case "manifest":
		version := fs.String("version", "", "release version (vMAJOR.MINOR.PATCH)")
		out := fs.String("out", release.ManifestFile, "output file")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		m, err := release.Build(*version, fs.Args())
		if err != nil {
			return err
		}
		return os.WriteFile(*out, m.Encode(), 0o644)
	case "sign":
		keyEnv := fs.String("key-env", "AGENT_SIGNING_KEY", "environment variable holding the private key")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if fs.NArg() != 1 {
			return errors.New("usage: airnode-release sign manifest.json")
		}
		secret := os.Getenv(*keyEnv)
		if secret == "" {
			return fmt.Errorf("%s is not set", *keyEnv)
		}
		key, err := release.ParsePrivateKey(secret)
		if err != nil {
			return err
		}
		raw, err := os.ReadFile(fs.Arg(0))
		if err != nil {
			return err
		}
		if _, err := release.ParseManifest(raw); err != nil {
			return err
		}
		return os.WriteFile(fs.Arg(0)+".sig", release.Sign(key, raw), 0o644)
	case "verify":
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if fs.NArg() != 1 {
			return errors.New("usage: airnode-release verify manifest.json")
		}
		raw, err := os.ReadFile(fs.Arg(0))
		if err != nil {
			return err
		}
		sig, err := os.ReadFile(fs.Arg(0) + ".sig")
		if err != nil {
			return err
		}
		keys, err := release.TrustedKeys()
		if err != nil {
			return err
		}
		if err := release.Verify(keys, raw, sig); err != nil {
			return err
		}
		fmt.Fprintln(stdout, "signature OK")
		return nil
	default:
		return fmt.Errorf("unknown command %q", args[0])
	}
}
