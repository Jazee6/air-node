// Package version 保存构建时注入的版本信息。
package version

// Version 由发布构建通过 -ldflags "-X github.com/Jazee6/air-node/agent/internal/version.Version=..." 注入。
var Version = "dev"

func String() string { return "airnode-agent " + Version }
