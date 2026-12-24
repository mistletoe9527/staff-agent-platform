import { useState } from 'react';
import { api } from '../api.js';
import { ErrorBanner, handleAuthError } from './Common.js';

/**
 * 员工绑定 / 修改自己的邮箱。
 * 邮箱用于平台侧映射飞书 open_id，CLI 可按邮箱前缀查询。
 */
export function EmailModal({
  currentEmail,
  onClose,
  onSaved,
  onUnauthorized,
}: {
  currentEmail: string | null;
  onClose: () => void;
  onSaved: (email: string | null) => void;
  onUnauthorized: () => void;
}): React.JSX.Element {
  const [email, setEmail] = useState(currentEmail ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (): Promise<void> => {
    const value = email.trim().toLowerCase();
    setBusy(true);
    setError(null);
    try {
      const saved = await api.updateMyEmail(value || null);
      onSaved(saved.email);
    } catch (mutationError) {
      setError(handleAuthError(mutationError, onUnauthorized));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(event) => event.stopPropagation()}>
        <header className="modal-head">
          <div>
            <h2>{currentEmail ? '修改邮箱' : '绑定邮箱'}</h2>
            <p className="sub">邮箱会关联到你的飞书 open_id，供平台按邮箱前缀查询</p>
          </div>
          <button className="modal-close" type="button" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </header>
        <ErrorBanner message={error} />
        <label className="field">
          <span>邮箱</span>
          <input
            type="email"
            value={email}
            autoFocus
            placeholder="name@company.com（留空表示清除）"
            onChange={(event) => setEmail(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void submit();
            }}
          />
        </label>
        <div className="modal-actions">
          <button className="secondary" type="button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="primary" type="button" onClick={() => void submit()} disabled={busy}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
}
