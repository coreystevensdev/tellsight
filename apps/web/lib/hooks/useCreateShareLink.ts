'use client';

import { useCallback, useRef, useState } from 'react';
import { ANALYTICS_EVENTS } from 'shared/constants';
import { trackClientEvent } from '@/lib/analytics';
import { fetchWithSession } from '@/lib/api-client';

type LinkStatus = 'idle' | 'creating' | 'done' | 'no_summary' | 'signed_out' | 'error';

const TIMEOUT_MS = 10_000;

export function useCreateShareLink() {
  const [status, setStatus] = useState<LinkStatus>('idle');
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [clipboardFailed, setClipboardFailed] = useState(false);
  // Bumped by every createLink and forgetLink, so only the newest request may set state.
  const latestRequest = useRef(0);

  const createLink = useCallback(async (datasetId: number): Promise<boolean> => {
    const request = ++latestRequest.current;
    const isSuperseded = () => request !== latestRequest.current;
    setStatus('creating');
    setShareUrl(null);
    setErrorMsg(null);
    setClipboardFailed(false);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const res = await fetchWithSession('/api/shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ datasetId }),
        credentials: 'same-origin',
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) {
        const body = await res.json().catch(() => null);
        if (isSuperseded()) return false;
        if (body?.error?.code === 'SUMMARY_NOT_CACHED') {
          setStatus('no_summary');
          return false;
        }
        if (res.status === 401) {
          setStatus('signed_out');
          return false;
        }
        throw new Error(body?.error?.message ?? `Request failed (${res.status})`);
      }

      const { data } = (await res.json()) as { data: { url: string } };
      trackClientEvent(ANALYTICS_EVENTS.SHARE_LINK_CREATED, { datasetId });
      // Counted even when superseded, since the row exists either way.
      if (isSuperseded()) return false;

      // commit the URL before attempting clipboard, the share exists in the DB
      setShareUrl(data.url);
      setStatus('done');

      try {
        await navigator.clipboard.writeText(data.url);
      } catch {
        if (!isSuperseded()) setClipboardFailed(true);
        return false;
      }
      return !isSuperseded();
    } catch (err) {
      clearTimeout(timer);
      if (isSuperseded()) return false;
      setErrorMsg(err instanceof Error ? err.message : 'Could not create the share link.');
      setStatus('error');
      return false;
    }
  }, []);

  const retryClipboard = useCallback(async (url: string): Promise<boolean> => {
    // Nothing awaits before the write: Safari refuses a clipboard write that has left the click.
    const request = latestRequest.current;
    const isSuperseded = () => request !== latestRequest.current;
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // After a copy that worked the field is hidden, so a refusal here has to show it.
      if (!isSuperseded()) setClipboardFailed(true);
      return false;
    }
    if (isSuperseded()) return false;
    setClipboardFailed(false);
    return true;
  }, []);

  const forgetLink = useCallback(() => {
    latestRequest.current++;
    setStatus('idle');
    setShareUrl(null);
    setErrorMsg(null);
    setClipboardFailed(false);
  }, []);

  return { status, shareUrl, errorMsg, clipboardFailed, createLink, retryClipboard, forgetLink };
}
