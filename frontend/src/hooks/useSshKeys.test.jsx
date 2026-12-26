import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import useSshKeys from './useSshKeys';

const listResponse = { ok: true, json: async () => ({ items: [] }) };

describe('useSshKeys downloadKey', () => {
  let clicked;

  beforeEach(() => {
    clicked = [];
    URL.createObjectURL = vi.fn(() => 'blob:key');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
      clicked.push({ href: this.href, download: this.download });
    });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('서버가 준 파일 이름으로 개인 키를 내려받는다', async () => {
    global.fetch = vi.fn(async (url) => (url === '/api/ssh-keys' ? listResponse : {
      ok: true,
      blob: async () => new Blob(['pem']),
      headers: new Headers({ 'content-disposition': "attachment; filename*=UTF-8''laptop" }),
    }));
    const { result } = renderHook(() => useSshKeys(true));

    await result.current.downloadKey('k1', { password: 'pw', otpCode: '654321' });

    const [url, init] = global.fetch.mock.calls.at(-1);
    expect(url).toBe('/api/ssh-keys/k1/download');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ password: 'pw', otp_code: '654321' });
    expect(clicked).toHaveLength(1);
    expect(clicked[0].download).toBe('laptop');
  });

  it('서버가 거절하면 사유를 던지고 아무것도 내려받지 않는다', async () => {
    global.fetch = vi.fn(async (url) => (url === '/api/ssh-keys' ? listResponse : {
      ok: false,
      json: async () => ({ detail: '키를 찾을 수 없습니다' }),
    }));
    const { result } = renderHook(() => useSshKeys(true));

    await expect(result.current.downloadKey('k1', { password: 'x' })).rejects.toThrow('키를 찾을 수 없습니다');
    expect(clicked).toHaveLength(0);
  });
});
