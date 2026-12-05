// Command airnode-agent 运行在节点上：
//
//	airnode-agent enroll  用接入令牌登记本节点（由安装脚本以 airnode 用户调用）
//	airnode-agent agent   常驻进程，以 airnode 用户运行，连接控制面并驱动 Xray
//	airnode-agent helper  root oneshot，由 systemd .path 单元触发，执行节点调优等特权操作（ADR-0006）
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"github.com/Jazee6/air-node/agent/internal/agent"
	"github.com/Jazee6/air-node/agent/internal/enroll"
	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/ledger"
	"github.com/Jazee6/air-node/agent/internal/protocol"
	"github.com/Jazee6/air-node/agent/internal/tlscert"
	"github.com/Jazee6/air-node/agent/internal/version"
	"github.com/Jazee6/air-node/agent/internal/xray"
)

const defaultStateDir = "/var/lib/airnode"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Stdout, os.Stderr))
}

var errNotImplemented = errors.New("not implemented yet")

func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		usage(stderr)
		return 2
	}
	var err error
	switch args[0] {
	case "agent":
		err = runAgent(ctx, args[1:], stderr)
	case "enroll":
		err = runEnroll(ctx, args[1:], stdout, stderr)
	case "helper":
		err = runHelper(ctx, args[1:])
	case "version", "--version", "-v":
		fmt.Fprintln(stdout, version.String())
		return 0
	case "help", "--help", "-h":
		usage(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, "unknown command %q\n\n", args[0])
		usage(stderr)
		return 2
	}
	if errors.Is(err, flag.ErrHelp) {
		return 2
	}
	if err != nil {
		fmt.Fprintf(stderr, "airnode-agent %s: %v\n", args[0], err)
		return 1
	}
	return 0
}

func usage(w io.Writer) {
	fmt.Fprint(w, `Usage: airnode-agent <command> [flags]

Commands:
  enroll    enroll this node with a one-time enrollment token
  agent     run the node agent (unprivileged, long-running)
  helper    apply privileged node changes (root, oneshot)
  version   print version
`)
}

func runEnroll(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("enroll", flag.ContinueOnError)
	fs.SetOutput(stderr)
	server := fs.String("server", "", "control plane URL, e.g. https://airnode.example.com")
	token := fs.String("token", "", "one-time enrollment token")
	stateDir := fs.String("state-dir", defaultStateDir, "state directory")
	osName := fs.String("os", "", "OS name reported to the control plane (default: /etc/os-release)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *server == "" || *token == "" {
		return errors.New("--server and --token are required")
	}
	if *osName == "" {
		*osName = agent.OSName()
	}
	id, err := enroll.Run(ctx, enroll.Options{Server: *server, Token: *token, StateDir: *stateDir, OS: *osName})
	if err != nil {
		return err
	}
	fmt.Fprintf(stdout, "enrolled as node %s\n", id.NodeID)
	return nil
}

func runAgent(ctx context.Context, args []string, stderr io.Writer) error {
	fs := flag.NewFlagSet("agent", flag.ContinueOnError)
	fs.SetOutput(stderr)
	stateDir := fs.String("state-dir", defaultStateDir, "state directory")
	xrayRelease := fs.String("xray-release-base", xray.DefaultReleaseBase, "base URL of Xray releases")
	if err := fs.Parse(args); err != nil {
		return err
	}
	id, err := identity.Load(*stateDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return errors.New("this node is not enrolled yet: run the install command from the AirNode admin UI")
		}
		return err
	}
	log := slog.New(slog.NewTextHandler(stderr, nil))
	log.Info("starting", "version", version.Version, "node", id.NodeID)
	// 启动时就准备好自签证书：首个 hello 即可上报，控制面据此生成订阅中的证书固定
	cert, err := tlscert.Ensure(filepath.Join(*stateDir, "tls"))
	if err != nil {
		return fmt.Errorf("self-signed certificate: %w", err)
	}
	certs := &tlscert.ACME{Dir: filepath.Join(*stateDir, "tls")}
	mgr := &xray.Manager{
		Installer:  &xray.Installer{Dir: filepath.Join(*stateDir, "xray"), ReleaseBase: *xrayRelease},
		ConfigPath: filepath.Join(*stateDir, "xray-config.json"),
		Log:        log,
		Options:    xray.Options{SelfSignedCert: cert.CertFile, SelfSignedKey: cert.KeyFile},
		Certs:      certs,
	}
	defer mgr.Stop()
	book, err := ledger.Open(filepath.Join(*stateDir, "ledger.db"))
	if err != nil {
		return fmt.Errorf("open usage ledger: %w", err)
	}
	defer book.Close()
	log.Info("usage ledger opened", "epoch", book.Epoch())
	a := &agent.Agent{
		ID: id, StateDir: *stateDir, Xray: mgr, Log: log, Ledger: book, Traffic: mgr, Online: mgr,
		SelfSigned: &protocol.SelfSignedCertificate{PEM: cert.PEM, ServerName: cert.ServerName},
		CSR:        certs,
	}
	return a.Run(ctx)
}

// runHelper 在 M5 中实现：校验 desired.json 并执行预定义动作。
func runHelper(_ context.Context, _ []string) error { return errNotImplemented }
