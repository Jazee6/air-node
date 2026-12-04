package enroll

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Jazee6/air-node/agent/internal/identity"
	"github.com/Jazee6/air-node/agent/internal/protocol"
)

func TestRun(t *testing.T) {
	var got protocol.EnrollRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != protocol.EnrollPath || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&got)
		if got.Token != "good" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(protocol.EnrollResponse{NodeID: "node-1"})
	}))
	defer srv.Close()

	dir := t.TempDir()
	if _, err := Run(context.Background(), Options{Server: srv.URL, Token: "bad", StateDir: dir}); err == nil {
		t.Fatal("expected error for bad token")
	}
	id, err := Run(context.Background(), Options{Server: srv.URL + "/", Token: "good", StateDir: dir, OS: "debian 12"})
	if err != nil {
		t.Fatal(err)
	}
	if id.NodeID != "node-1" || got.OS != "debian 12" || got.PublicKey != identity.PublicKeyString(id.PrivateKey) {
		t.Fatalf("unexpected %+v %+v", id, got)
	}
	loaded, err := identity.Load(dir)
	if err != nil || loaded.Server != srv.URL {
		t.Fatalf("load: %v %+v", err, loaded)
	}
}
