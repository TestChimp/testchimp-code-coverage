package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"

	// Starts the TestChimp cover helper when TESTCHIMP_COVER_ADDR is set; does nothing otherwise.
	_ "github.com/TestChimp/testchimp-go-cover/autostart"
)

var cart = &Cart{}

func handleCart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var body struct {
		Item string `json:"item"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	count := cart.Add(r.Context(), body.Item)
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]int{"count": count})
}

// Nothing in the tests calls this, so its evidence should show zero covered lines.
func handleRefund(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{"status": "refunded"})
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/cart", handleCart)
	mux.HandleFunc("/api/refund", handleRefund)
	mux.Handle("/app.js", http.FileServer(http.Dir("web/dist")))
	mux.Handle("/app.js.map", http.FileServer(http.Dir("web/dist")))
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("content-type", "text/html")
		_, _ = w.Write([]byte(`<!doctype html><div id="root"></div><script src="/app.js"></script>`))
	})

	addr := "127.0.0.1:" + envOr("PORT", "4311")
	log.Printf("listening on %s", addr)
	log.Fatal(http.ListenAndServe(addr, mux))
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
