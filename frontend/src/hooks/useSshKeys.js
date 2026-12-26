import { useCallback, useEffect, useState } from 'react';
import { authHeaders } from '../utils/auth';
import { filenameFromDisposition, triggerDownload } from './useFileDownload';

const DEFAULT_KEY_FILENAME = 'ssh-key';
const BLOB_URL_RELEASE_MS = 1000;

const useSshKeys = (isAuthenticated) => {
  const [keys, setKeys] = useState([]);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!isAuthenticated) return [];
    setLoading(true);
    try {
      const res = await fetch('/api/ssh-keys', { headers: authHeaders() });
      if (!res.ok) return [];
      const data = await res.json();
      setKeys(data.items || []);
      return data.items || [];
    } finally {
      setLoading(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (isAuthenticated) refresh();
    else setKeys([]);
  }, [isAuthenticated, refresh]);

  const createKey = async ({ name, privateKey, passphrase, publicKey }) => {
    const res = await fetch('/api/ssh-keys', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        name,
        private_key: privateKey,
        passphrase: passphrase || null,
        public_key: publicKey || null,
      }),
    });
    if (!res.ok) throw new Error((await res.json()).detail || 'Failed to add key');
    await refresh();
  };

  const deleteKey = async (id) => {
    const res = await fetch(`/api/ssh-keys/${id}`, { method: 'DELETE', headers: authHeaders() });
    if (!res.ok) throw new Error((await res.json()).detail || 'Failed to delete key');
    await refresh();
  };

  // 부분 업데이트. private_key 비어있으면 기존 키 유지 (write-once 정책).
  const updateKey = async (id, { name, privateKey, passphrase, publicKey, clearPassphrase }) => {
    const body = {};
    if (name !== undefined) body.name = name;
    if (publicKey !== undefined) body.public_key = publicKey;
    if (privateKey) body.private_key = privateKey;
    if (clearPassphrase) body.clear_passphrase = true;
    else if (passphrase) body.passphrase = passphrase;
    const res = await fetch(`/api/ssh-keys/${id}`, {
      method: 'PUT',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error((await res.json()).detail || 'Failed to update key');
    await refresh();
  };

  // 저장한 개인 키를 파일로 받는다. 서버가 비밀번호(OTP 를 켰다면 코드까지)를 다시 확인한다.
  const downloadKey = async (id, { password, otpCode }) => {
    const res = await fetch(`/api/ssh-keys/${id}/download`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ password, otp_code: otpCode || null }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.detail || 'Failed to download key');
    }
    const url = URL.createObjectURL(await res.blob());
    triggerDownload(url, filenameFromDisposition(res.headers.get('content-disposition'), DEFAULT_KEY_FILENAME));
    setTimeout(() => URL.revokeObjectURL(url), BLOB_URL_RELEASE_MS);
  };

  return { keys, loading, refresh, createKey, updateKey, deleteKey, downloadKey };
};

export default useSshKeys;
