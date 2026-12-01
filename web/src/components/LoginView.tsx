import React, { useState } from 'react';
import { KeyRound, Lock, ShieldCheck } from 'lucide-react';
import { api } from '../api';

export const LoginView: React.FC<{ onSuccess: () => void }> = ({ onSuccess }) => {
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submitCode = async (raw: string) => {
    const cleaned = raw.replace(/\D/g, '').slice(0, 6);
    if (cleaned.length !== 6) return;
    setLoading(true);
    setError(null);
    try {
      await api.login(cleaned);
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'OTP 校验失败');
      setCode('');
    } finally {
      setLoading(false);
    }
  };

  const handleChange = (val: string) => {
    const digits = val.replace(/\D/g, '').slice(0, 6);
    setCode(digits);
    setError(null);
    if (digits.length === 6) {
      void submitCode(digits);
    }
  };

  return (
    <div className="login-page">
      <div className="login-card">
        <div className="login-icon">
          <ShieldCheck size={28} />
        </div>
        <h1>nmem-view</h1>
        <p className="login-subtitle">
          不可变记忆库可视化视图 · 请输入认证器中的 6 位动态口令 (TOTP)
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitCode(code);
          }}
        >
          <div className="otp-input-wrap">
            <KeyRound size={17} />
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              maxLength={6}
              value={code}
              onChange={(e) => handleChange(e.target.value)}
              placeholder="000000"
              disabled={loading}
              className="otp-input"
            />
          </div>

          {error && <div className="inline-error">{error}</div>}

          <button
            type="submit"
            className="primary-btn full-width"
            disabled={loading || code.length !== 6}
          >
            <Lock size={15} />
            {loading ? '正在验证...' : '验证并进入'}
          </button>
        </form>

        <div className="login-footnote">
          使用 <code>nmem-view init-otp</code> 生成密钥并绑定 Authenticator
        </div>
      </div>
    </div>
  );
};
