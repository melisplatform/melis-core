<?php

/**
 * Melis Technology (http://www.melistechnology.com)
 *
 * @copyright Copyright (c) 2016 Melis Technology (http://www.melistechnology.com)
 *
 */

namespace MelisCore\Service;

/**
 * Encrypts short secrets that the platform must be able to read back (the password of an external
 * account, such as an SMTP server) before they are stored, and decrypts them when they are used.
 *
 * The key is never stored with the data. It comes from the MELIS_SECRET_KEY environment variable
 * when it is set; otherwise from a key file kept outside the public folder (data/melis-secret.key,
 * or the path in MELIS_SECRET_KEY_FILE), created the first time a secret is encrypted. Values
 * encrypted with the key file stay readable once MELIS_SECRET_KEY is set: needsUpdate() tells the
 * caller to encrypt them again with the current key.
 *
 * A value saved before it was encrypted is returned as it is, so callers can encrypt it in place.
 *
 * Stateless apart from the key; registered as MelisCoreSecret in the service manager.
 */
class MelisCoreSecretService
{
    private const PREFIX = 'enc:v1:';
    private const KEY_FILE = 'data/melis-secret.key';

    /** @var string[]|null keys that can decrypt, the one that encrypts first */
    private $keys = null;

    /**
     * The secret, encrypted with the current key. An empty secret stays empty.
     *
     * @throws \RuntimeException when no key can be read or created
     */
    public function encrypt(string $secret): string
    {
        if ($secret === '') {
            return '';
        }
        $nonce = random_bytes(SODIUM_CRYPTO_SECRETBOX_NONCEBYTES);

        return self::PREFIX . base64_encode($nonce . sodium_crypto_secretbox($secret, $nonce, $this->currentKey()));
    }

    /**
     * The secret as it was typed; a value that was never encrypted is returned unchanged. Null when
     * the value was encrypted with a key that is no longer available.
     */
    public function decrypt(?string $stored): ?string
    {
        $stored = (string) $stored;
        if (!$this->isEncrypted($stored)) {
            return $stored;
        }
        foreach ($this->keys() as $key) {
            $secret = $this->open($stored, $key);
            if ($secret !== null) {
                return $secret;
            }
        }

        return null;
    }

    public function isEncrypted(?string $stored): bool
    {
        return strncmp((string) $stored, self::PREFIX, strlen(self::PREFIX)) === 0;
    }

    /**
     * True when a stored value should be encrypted again: it was saved before secrets were
     * encrypted, or with a key that is no longer the current one (and can still be read).
     */
    public function needsUpdate(?string $stored): bool
    {
        $stored = (string) $stored;
        if ($stored === '') {
            return false;
        }
        if (!$this->isEncrypted($stored)) {
            return true;
        }
        $keys = $this->keys();
        if (empty($keys) || $this->open($stored, $keys[0]) !== null) {
            return false;
        }

        return $this->decrypt($stored) !== null;
    }

    private function open(string $stored, string $key): ?string
    {
        $raw = base64_decode(substr($stored, strlen(self::PREFIX)), true);
        if ($raw === false || strlen($raw) <= SODIUM_CRYPTO_SECRETBOX_NONCEBYTES) {
            return null;
        }
        $secret = sodium_crypto_secretbox_open(
            substr($raw, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES),
            substr($raw, 0, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES),
            $key
        );

        return $secret === false ? null : $secret;
    }

    /** The key that encrypts, created in the key file when there is none yet. */
    private function currentKey(): string
    {
        $keys = $this->keys();
        if (empty($keys)) {
            $this->createKeyFile();
            $this->keys = null;
            $keys = $this->keys();
        }
        if (empty($keys)) {
            throw new \RuntimeException('MelisCoreSecret: no encryption key available (set MELIS_SECRET_KEY or make ' . $this->keyFile() . ' writable).');
        }

        return $keys[0];
    }

    /** @return string[] */
    private function keys(): array
    {
        if ($this->keys === null) {
            $this->keys = [];
            $fromEnv = (string) getenv('MELIS_SECRET_KEY');
            if ($fromEnv !== '') {
                // Any text is accepted: it is turned into a key of the right size.
                $this->keys[] = sodium_crypto_generichash($fromEnv, '', SODIUM_CRYPTO_SECRETBOX_KEYBYTES);
            }
            $fromFile = $this->readKeyFile();
            if ($fromFile !== null) {
                $this->keys[] = $fromFile;
            }
        }

        return $this->keys;
    }

    private function keyFile(): string
    {
        $path = (string) getenv('MELIS_SECRET_KEY_FILE');

        return $path !== '' ? $path : self::KEY_FILE;
    }

    private function readKeyFile(): ?string
    {
        $file = $this->keyFile();
        if (!is_file($file) || !is_readable($file)) {
            return null;
        }
        $key = base64_decode(trim((string) file_get_contents($file)), true);

        return ($key !== false && strlen($key) === SODIUM_CRYPTO_SECRETBOX_KEYBYTES) ? $key : null;
    }

    private function createKeyFile(): void
    {
        $file = $this->keyFile();
        $dir = dirname($file);
        if (!is_dir($dir)) {
            @mkdir($dir, 0700, true);
        }
        // Readable by the PHP user only, from the start; 'x' never replaces a key another request
        // has just written.
        $mask = umask(0077);
        $handle = @fopen($file, 'x');
        umask($mask);
        if ($handle === false) {
            return;
        }
        fwrite($handle, base64_encode(random_bytes(SODIUM_CRYPTO_SECRETBOX_KEYBYTES)) . "\n");
        fclose($handle);
    }
}
