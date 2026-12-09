import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { withBase } from '../base';

const OTP_LENGTH = 6;

export const LoginView: React.FC<{ onSuccess: () => void; expired?: boolean }> = ({
  onSuccess,
  expired = false,
}) => {
  const [code, setCode] = useState('');
  const [focused, setFocused] = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shaking, setShaking] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const triggerShake = () => {
    setShaking(false);
    window.requestAnimationFrame(() => {
      setShaking(true);
      window.setTimeout(() => setShaking(false), 400);
    });
  };

  const submitCode = async (digits: string) => {
    if (verifying || digits.length !== OTP_LENGTH) return;
    setVerifying(true);
    setError(null);
    try {
      await api.login(digits);
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : '动态口令校验失败，请重试');
      setCode('');
      triggerShake();
      window.setTimeout(() => inputRef.current?.focus(), 60);
    } finally {
      setVerifying(false);
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (verifying) return;
    const digits = e.target.value.replace(/\D/g, '').slice(0, OTP_LENGTH);
    setCode(digits);
    if (digits.length > 0 && error) {
      setError(null);
    }
    if (digits.length === OTP_LENGTH) {
      void submitCode(digits);
    }
  };

  const activeIndex = Math.min(code.length, OTP_LENGTH - 1);

  return (
    <div className="auth-overlay">
      <div className={`auth-card ${expired ? 'auth-card-expired' : ''}`} data-auth-expired={expired ? 'true' : 'false'}>
        <div className="auth-logo">
          <img className="auth-logo-img" src={withBase('/logo.svg')} alt="nmem-view" width={64} height={64} />
          <div className="auth-logo-text">
            <span className="auth-prompt">◈</span> nmem-view
          </div>
        </div>

        <h2>动态口令验证</h2>
        <p className="auth-subtitle">
          {expired ? '会话已过期，请重新输入动态口令继续' : '请输入认证器中的 6 位 TOTP 验证码'}
        </p>

        <form
          className="auth-form"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            if (code.length === OTP_LENGTH) void submitCode(code);
          }}
        >
          <div
            className={`otp-boxes ${verifying ? 'verifying' : ''} ${error ? 'error' : ''} ${
              shaking ? 'shake' : ''
            }`}
            aria-label="6 位动态口令"
            onClick={() => inputRef.current?.focus()}
          >
            <input
              ref={inputRef}
              className="otp-hidden-input"
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={OTP_LENGTH}
              autoComplete="one-time-code"
              aria-label="6 位 TOTP 验证码"
              value={code}
              onChange={handleChange}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              disabled={verifying}
              autoFocus
            />
            {Array.from({ length: OTP_LENGTH }).map((_, idx) => {
              const char = code[idx] ?? '';
              const isFilled = char !== '';
              const isActive = focused && !verifying && idx === activeIndex && !isFilled;
              const slot = (
                <div
                  key={idx}
                  aria-hidden="true"
                  className={`otp-slot ${isFilled ? 'filled' : ''} ${isActive ? 'active' : ''}`}
                >
                  {char}
                </div>
              );
              // TOTP codes are read as two triples (123-456); the dash keeps
              // the eye from re-counting six identical boxes.
              return idx === OTP_LENGTH / 2 ? (
                <React.Fragment key={idx}>
                  <span className="otp-separator" aria-hidden="true" />
                  {slot}
                </React.Fragment>
              ) : (
                slot
              );
            })}
          </div>

          <div className="otp-feedback" aria-live="polite">
            {verifying ? (
              <div className="otp-status">正在验证…</div>
            ) : (
              <div className="otp-hint">点按输入 · 支持粘贴与验证码自动填充</div>
            )}
          </div>
        </form>

        {error && <div className="auth-error">{error}</div>}

        <div className="auth-footnote">
          服务端绑定 TOTP · 只读不可变记忆视图 · SQLite 触发器实时推送
        </div>
      </div>
    </div>
  );
};
