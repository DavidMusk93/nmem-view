use anyhow::{anyhow, Result};
use data_encoding::BASE32_NOPAD;
use hmac::{Hmac, Mac};
use qrcode::render::unicode;
use qrcode::QrCode;
use rand::RngCore;
use sha1::Sha1;
use subtle::ConstantTimeEq;

type HmacSha1 = Hmac<Sha1>;

pub const TOTP_PERIOD_SECS: u64 = 30;
pub const TOTP_DIGITS: u32 = 6;
pub const TOTP_SKEW_STEPS: i64 = 1;

/// Generate a random 160-bit Base32 TOTP secret (RFC 4226 / RFC 6238 standard).
pub fn generate_totp_secret() -> String {
    let mut bytes = [0u8; 20];
    rand::thread_rng().fill_bytes(&mut bytes);
    BASE32_NOPAD.encode(&bytes)
}

pub fn decode_base32_secret(secret: &str) -> Result<Vec<u8>> {
    let normalized: String = secret
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '=')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if normalized.is_empty() {
        return Err(anyhow!("TOTP secret is empty"));
    }
    BASE32_NOPAD
        .decode(normalized.as_bytes())
        .map_err(|e| anyhow!("invalid Base32 TOTP secret: {e}"))
}

pub fn compute_totp_for_step(secret_bytes: &[u8], step: u64) -> Result<String> {
    let mut mac =
        HmacSha1::new_from_slice(secret_bytes).map_err(|_| anyhow!("invalid HMAC key"))?;
    mac.update(&step.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let offset = (digest[19] & 0x0f) as usize;
    let binary = ((digest[offset] as u32 & 0x7f) << 24)
        | ((digest[offset + 1] as u32) << 16)
        | ((digest[offset + 2] as u32) << 8)
        | (digest[offset + 3] as u32);
    let modulo = 10u32.pow(TOTP_DIGITS);
    Ok(format!("{:06}", binary % modulo))
}

/// Verifies a 6-digit TOTP code against the current Unix timestamp (±1 step skew).
/// Returns the matched time step on success so callers can enforce replay protection.
pub fn verify_totp(secret: &str, code: &str, unix_secs: u64) -> Result<Option<u64>> {
    let cleaned: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
    if cleaned.len() != TOTP_DIGITS as usize {
        return Ok(None);
    }
    let secret_bytes = decode_base32_secret(secret)?;
    let current_step = (unix_secs / TOTP_PERIOD_SECS) as i64;

    for delta in -TOTP_SKEW_STEPS..=TOTP_SKEW_STEPS {
        let candidate_step = current_step + delta;
        if candidate_step < 0 {
            continue;
        }
        let expected = compute_totp_for_step(&secret_bytes, candidate_step as u64)?;
        if expected.as_bytes().ct_eq(cleaned.as_bytes()).into() {
            return Ok(Some(candidate_step as u64));
        }
    }
    Ok(None)
}

pub fn build_otpauth_uri(issuer: &str, account: &str, secret: &str) -> String {
    let enc_issuer = url_encode(issuer);
    let enc_account = url_encode(account);
    format!(
        "otpauth://totp/{enc_issuer}:{enc_account}?secret={secret}&issuer={enc_issuer}&algorithm=SHA1&digits={TOTP_DIGITS}&period={TOTP_PERIOD_SECS}"
    )
}

pub fn render_terminal_qr(uri: &str) -> Result<String> {
    let code = QrCode::new(uri.as_bytes())?;
    let image = code
        .render::<unicode::Dense1x2>()
        .dark_color(unicode::Dense1x2::Light)
        .light_color(unicode::Dense1x2::Dark)
        .build();
    Ok(image)
}

fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn totp_roundtrip_and_skew() {
        let secret = generate_totp_secret();
        let bytes = decode_base32_secret(&secret).unwrap();
        let now = 1_750_000_000u64;
        let step = now / TOTP_PERIOD_SECS;
        let code = compute_totp_for_step(&bytes, step).unwrap();

        assert_eq!(verify_totp(&secret, &code, now).unwrap(), Some(step));
        assert_eq!(verify_totp(&secret, &code, now + 29).unwrap(), Some(step));
        assert!(verify_totp(&secret, "000000", now).unwrap().is_none() || code == "000000");
    }
}
