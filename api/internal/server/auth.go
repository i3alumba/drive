package server

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type contextKey string

const userContextKey contextKey = "driveUser"

type User struct {
	ID           string `json:"id"`
	Username     string `json:"username"`
	DriveAllowed bool   `json:"-"`
}

type AuthValidator struct {
	validateURL string
	client      *http.Client
}

func NewAuthValidator(validateURL string) *AuthValidator {
	return newAuthValidator(validateURL, "https")
}

// Explicit legacy deployment compatibility only. Never called after a TLS
// connection/verification failure; the selected fixed URL must itself be HTTP.
func NewLegacyHTTPAuthValidator(validateURL string) *AuthValidator {
	if validateURL != "http://auth:8000/api/user/" {
		return nil
	}
	return newAuthValidator(validateURL, "http")
}

func newAuthValidator(validateURL, scheme string) *AuthValidator {
	endpoint, err := url.Parse(validateURL)
	if err != nil || endpoint.Scheme != scheme || endpoint.Hostname() == "" ||
		endpoint.User != nil || endpoint.Path != "/api/user/" || endpoint.RawPath != "" ||
		endpoint.RawQuery != "" || endpoint.ForceQuery || endpoint.Fragment != "" || strings.HasSuffix(endpoint.Host, ":") ||
		strings.Contains(validateURL, "#") || strings.IndexFunc(validateURL, func(r rune) bool { return r <= 32 || r >= 127 }) >= 0 {
		return nil
	}
	if port := endpoint.Port(); port != "" {
		value, err := strconv.Atoi(port)
		if err != nil || value < 1 || value > 65535 {
			return nil
		}
	}
	return &AuthValidator{
		validateURL: validateURL,
		client: &http.Client{
			Timeout: 5 * time.Second,
			Transport: &http.Transport{
				Proxy:               nil,
				DialContext:         (&net.Dialer{Timeout: 3 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
				TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12},
				TLSHandshakeTimeout: 3 * time.Second, ResponseHeaderTimeout: 3 * time.Second,
				IdleConnTimeout: 60 * time.Second, MaxIdleConns: 8, MaxIdleConnsPerHost: 4,
				ForceAttemptHTTP2: true,
			},
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

func (v *AuthValidator) Middleware(next http.Handler) http.Handler {
	if v == nil {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/healthz" || r.URL.Path == "/readyz" {
				next.ServeHTTP(w, r)
				return
			}
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "authentication is not configured"})
		})
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" || r.URL.Path == "/readyz" {
			next.ServeHTTP(w, r)
			return
		}

		token := bearerToken(r)
		if token == "" {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "missing bearer token"})
			return
		}
		user, status := v.validateStatus(r.Context(), token)
		if status != http.StatusOK {
			message := "invalid bearer token"
			if status == http.StatusServiceUnavailable {
				message = "authentication temporarily unavailable"
			}
			writeJSON(w, status, map[string]string{"error": message})
			return
		}
		if !user.DriveAllowed {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "Drive access is not granted"})
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), userContextKey, user)))
	})
}

func (v *AuthValidator) Validate(ctx context.Context, token string) (User, bool) {
	user, status := v.validateStatus(ctx, token)
	return user, status == http.StatusOK
}

func (v *AuthValidator) validateStatus(ctx context.Context, token string) (User, int) {
	if v == nil || v.client == nil {
		return User{}, http.StatusServiceUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, v.validateURL, nil)
	if err != nil {
		return User{}, http.StatusServiceUnavailable
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := v.client.Do(req)
	if err != nil {
		return User{}, http.StatusServiceUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return User{}, http.StatusUnauthorized
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return User{}, http.StatusServiceUnavailable
	}
	user, err := decodeUser(resp)
	if err != nil || user.ID == "" || user.Username == "" {
		return User{}, http.StatusUnauthorized
	}
	return user, http.StatusOK
}

func (v *AuthValidator) Valid(ctx context.Context, token string) bool {
	_, ok := v.Validate(ctx, token)
	return ok
}

func decodeUser(resp *http.Response) (User, error) {
	var raw any
	decoder := json.NewDecoder(io.LimitReader(resp.Body, 1<<20))
	decoder.UseNumber()
	if err := decoder.Decode(&raw); err != nil {
		return User{}, err
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return User{}, errors.New("unexpected authentication response")
	}
	if list, ok := raw.([]any); ok {
		if len(list) != 1 {
			return User{}, nil
		}
		raw = list[0]
	}
	obj, ok := raw.(map[string]any)
	if !ok {
		return User{}, nil
	}
	id := valueToString(obj["id"])
	parsedID, err := strconv.ParseInt(id, 10, 64)
	if err != nil || parsedID <= 0 || strconv.FormatInt(parsedID, 10) != id {
		return User{}, errors.New("invalid storage owner ID")
	}
	username, ok := obj["username"].(string)
	if !ok || username == "" {
		return User{}, errors.New("invalid authentication username")
	}
	services, _ := obj["services"].(map[string]any)
	allowed, _ := services["drive"].(bool)
	return User{ID: id, Username: username, DriveAllowed: allowed}, nil
}

func valueToString(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case float64:
		return strconv.FormatInt(int64(v), 10)
	case json.Number:
		return v.String()
	default:
		return ""
	}
}

func currentUser(r *http.Request) User {
	if user, ok := r.Context().Value(userContextKey).(User); ok {
		return user
	}
	return User{ID: "anonymous", Username: "anonymous"}
}

func bearerToken(r *http.Request) string {
	value := r.Header.Get("Authorization")
	if strings.HasPrefix(strings.ToLower(value), "bearer ") {
		return strings.TrimSpace(value[len("Bearer "):])
	}
	// Media elements need cookie authentication, but mutation requests must carry
	// an explicit header so another same-site application cannot forge form posts.
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return ""
	}
	if cookie, err := r.Cookie("access_token"); err == nil {
		return strings.TrimSpace(cookie.Value)
	}
	return ""
}
