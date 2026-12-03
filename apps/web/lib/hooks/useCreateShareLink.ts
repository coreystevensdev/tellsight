'use client';

import { useCallback, useState } from 'react';
import { ANALYTICS_EVENTS } from 'shared/constants';
import { trackClientEvent } from '@/lib/analytics';

type LinkStatus = 'idle' | 'creating' | 'done' | 'no_summary' | 'error';

const TIMEOUT_MS = 10_000;

export function useCreateShareLink() {
  const [status, setStatus] = useState<LinkStatus>('idle');
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [clipboardFailed, setClipboardFailed] = useState(false);

  const createLink = useCallback(async (datasetId: number): Promise<boolean> => {
    setStatus('creating');
    setShareUrl(null);
    setErrorMsg(null);
    setClipboardFailed(false);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const res = await fetch('/api/shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ datasetId }),
        credentials: 'same-origin',
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) {
        const body = await res.json().catch(() => null);
        if (body?.error?.code === 'SUMMARY_NOT_CACHED') {
          setStatus('no_summary');
          return false;
        }
        throw new Error(body?.error?.message ?? `Request failed (${res.status})`);
      }

      const { data } = (await res.json()) as { data: { url: string } };

      // commit the URL before attempting clipboard, the share exists in the DB
      setShareUrl(data.url);
      setStatus('done');
      trackClientEvent(ANALYTICS_EVENTS.SHARE_LINK_CREATED, { datasetId });

      try {
        await navigator.clipboard.writeText(data.url);
        return true;
      } catch {
        setClipboardFailed(true);
        return false;
      }
    } catch (err) {
      clearTimeout(timer);
      setErrorMsg(err instanceof Error ? err.message : 'Could not create the share link.');
      setStatus('error');
      return false;
    }
  }, []);

  const retryClipboard = useCallback(async (url: string): Promise<boolean> => {
    // Nothing awaits before the write: Safari refuses a clipboard write that has left the click.
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      return false;
    }
    setClipboardFailed(false);
    return true;
  }, []);

  const forgetLink = useCallback(() => {
    setStatus('idle');
    setShareUrl(null);
    setErrorMsg(null);
    setClipboardFailed(false);
  }, []);

  return { status, shareUrl, errorMsg, clipboardFailed, createLink, retryClipboard, forgetLink };
}
