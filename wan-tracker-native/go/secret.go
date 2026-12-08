package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// Secrets (the Discord webhook) are stored in the DB encrypted with AES-256-GCM. The key lives
// outside the data dir, so a copied/backed-up database alone does not reveal them. It does not
// protect against someone with root on the router, who can read both.
const secretKeyPath = "/etc/wan-tracker/secret.key"
const secretPrefix = "enc:v1:"

func loadSecretKey() ([]byte, error) {
	if b, err := os.ReadFile(secretKeyPath); err == nil {
		if len(b) != 32 {
			return nil, fmt.Errorf("%s 长度不对 (%d 字节)", secretKeyPath, len(b))
		}
		return b, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(secretKeyPath), 0700); err != nil {
		return nil, err
	}
	if err := os.WriteFile(secretKeyPath, key, 0600); err != nil {
		return nil, err
	}
	return key, nil
}

func secretAEAD() (cipher.AEAD, error) {
	key, err := loadSecretKey()
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func sealSecret(plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	aead, err := secretAEAD()
	if err != nil {
		return "", err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	return secretPrefix + base64.StdEncoding.EncodeToString(aead.Seal(nonce, nonce, []byte(plain), nil)), nil
}

// openSecret decrypts a stored value; values without the prefix are legacy plaintext.
func openSecret(stored string) (string, error) {
	if !strings.HasPrefix(stored, secretPrefix) {
		return stored, nil
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(stored, secretPrefix))
	if err != nil {
		return "", err
	}
	aead, err := secretAEAD()
	if err != nil {
		return "", err
	}
	if len(raw) < aead.NonceSize() {
		return "", errors.New("密文过短")
	}
	plain, err := aead.Open(nil, raw[:aead.NonceSize()], raw[aead.NonceSize():], nil)
	if err != nil {
		return "", fmt.Errorf("解密失败（%s 可能被替换过）: %w", secretKeyPath, err)
	}
	return string(plain), nil
}

// webhookHint shows enough to recognise which webhook is configured without revealing its token.
func webhookHint(u string) string {
	if u == "" {
		return ""
	}
	host := "webhook"
	if pu, err := url.Parse(u); err == nil && pu.Host != "" {
		host = pu.Host
	}
	tail := u
	if len(tail) > 4 {
		tail = tail[len(tail)-4:]
	}
	return host + " · 令牌末尾 " + tail
}

// stripURL removes the request URL (which embeds the webhook token) from net/http errors.
func stripURL(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		return fmt.Errorf("%s 请求失败: %w", ue.Op, ue.Err)
	}
	return err
}
