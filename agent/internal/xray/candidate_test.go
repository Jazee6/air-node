package xray

import (
	"path/filepath"
	"testing"
)

func TestCandidatePathKeepsJSONExtension(t *testing.T) {
	got := candidatePath("/var/lib/airnode/xray-config.json")
	if got != "/var/lib/airnode/xray-config.next.json" {
		t.Fatalf("candidatePath = %q", got)
	}
	if filepath.Ext(got) != ".json" {
		t.Fatalf("extension = %q, want .json", filepath.Ext(got))
	}
}
