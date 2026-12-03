import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';

vi.mock('@/lib/analytics', () => ({
  trackClientEvent: vi.fn(),
}));

import { ShareOptions } from '@/app/dashboard/ShareOptions';
import { trackClientEvent } from '@/lib/analytics';
import { useDashboardSharing } from './useDashboardSharing';

const LINK = 'https://tellsight.example/share/k3y';
const CREATED = { ok: true, json: () => Promise.resolve({ data: { url: LINK } }) } as Response;
const NOT_CACHED = {
  ok: false,
  status: 409,
  json: () => Promise.resolve({ error: { code: 'SUMMARY_NOT_CACHED' } }),
} as Response;

const writeText = vi.fn();
Object.assign(navigator, { clipboard: { writeText } });

let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  vi.mocked(trackClientEvent).mockClear();
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(CREATED);
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface HarnessProps {
  datasetId: number | null;
  summary?: string;
  staleAt?: string | null;
}

function Harness({ datasetId, summary, staleAt }: HarnessProps) {
  const captureRef = useRef<HTMLDivElement>(null);
  const sharing = useDashboardSharing(captureRef, datasetId, summary, staleAt);
  return (
    <ShareOptions
      status={sharing.shareStatus}
      onGenerate={sharing.generatePng}
      onDownload={sharing.downloadPng}
      onCopy={sharing.copyToClipboard}
      onCopyLink={sharing.copyLink}
      linkStatus={sharing.linkStatus}
      uncopiedLink={sharing.uncopiedLink}
    />
  );
}

const DASHBOARD: HarnessProps = { datasetId: 5, summary: 'Revenue rose 12%.', staleAt: null };

function refuseClipboard() {
  writeText.mockRejectedValueOnce(new DOMException('Document is not focused.', 'NotAllowedError'));
}

async function clickCopyLink() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
  });
}

// One share row exists after this, and its link sits in the field.
async function makeLinkTheClipboardRefuses() {
  refuseClipboard();
  const view = render(<Harness {...DASHBOARD} />);
  await clickCopyLink();
  expect(screen.getByRole('textbox', { name: 'Share link' })).toHaveValue(LINK);
  return view;
}

describe('useDashboardSharing, copy link', () => {
  it('writes the same link on a second click instead of making another share', async () => {
    await makeLinkTheClipboardRefuses();
    refuseClipboard();

    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    // Safari refuses a write that comes after an await, so it has to have happened already.
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith(LINK);
    await act(async () => {});

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'Share link' })).toHaveValue(LINK);
  });

  it('says the link was copied once a second click gets it onto the clipboard', async () => {
    await makeLinkTheClipboardRefuses();

    await clickCopyLink();

    expect(screen.getByText('Link copied!')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('copies the same link again on a click after a successful copy', async () => {
    render(<Harness {...DASHBOARD} />);
    await clickCopyLink();
    expect(screen.getByText('Link copied!')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith(LINK);
    await act(async () => {});

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('puts the link in the field when the clipboard refuses a click after a successful copy', async () => {
    render(<Harness {...DASHBOARD} />);
    await clickCopyLink();
    expect(screen.queryByRole('textbox')).toBeNull();

    refuseClipboard();
    await clickCopyLink();

    expect(screen.getByRole('textbox', { name: 'Share link' })).toHaveValue(LINK);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the dataset changes', { datasetId: 6 }],
    ['the summary changes', { summary: 'Revenue fell 3%.' }],
    ['the summary goes stale', { staleAt: '2026-12-03T00:00:00.000Z' }],
  ])('forgets the link when %s, so the next click makes a new share', async (_, change) => {
    const { rerender } = await makeLinkTheClipboardRefuses();

    rerender(<Harness {...DASHBOARD} {...change} />);
    expect(screen.queryByRole('textbox')).toBeNull();

    await clickCopyLink();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('drops a no-summary message when the dataset changes', async () => {
    fetchSpy.mockResolvedValueOnce(NOT_CACHED);
    const { rerender } = render(<Harness {...DASHBOARD} />);
    await clickCopyLink();
    expect(screen.getByText(/needs a saved, up-to-date summary/)).toBeTruthy();

    rerender(<Harness {...DASHBOARD} datasetId={6} />);

    expect(screen.queryByText(/needs a saved, up-to-date summary/)).toBeNull();
  });

  it.each([
    ['a link', CREATED, [['share_link.created', { datasetId: 5 }]]],
    ['a missing summary', NOT_CACHED, []],
    ['a failed request', new TypeError('Failed to fetch'), []],
  ])('ignores %s that comes back after the dataset changed', async (_, outcome, tracked) => {
    const request = Promise.withResolvers<Response>();
    fetchSpy.mockReturnValueOnce(request.promise);
    refuseClipboard();
    const { rerender } = render(<Harness {...DASHBOARD} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));

    rerender(<Harness {...DASHBOARD} datasetId={6} />);
    await act(async () => {
      if (outcome instanceof Error) request.reject(outcome);
      else request.resolve(outcome);
    });

    expect(writeText).not.toHaveBeenCalled();
    // Every message ShareOptions shows is a status region, the field's included.
    expect(screen.queryAllByRole('status')).toHaveLength(0);
    // A superseded link was still made, so it counts.
    expect(vi.mocked(trackClientEvent).mock.calls).toEqual(tracked);
  });

  it('ignores a second-click copy that lands after the dataset changed', async () => {
    const { rerender } = await makeLinkTheClipboardRefuses();
    const write = Promise.withResolvers<void>();
    writeText.mockReturnValueOnce(write.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledTimes(2);

    rerender(<Harness {...DASHBOARD} datasetId={6} />);
    await act(async () => write.resolve());

    expect(screen.queryAllByRole('status')).toHaveLength(0);
  });

  it('leaves a newer uncopied link alone when a second-click copy of the old one lands late', async () => {
    const newer = 'https://tellsight.example/share/n3w';
    const { rerender } = await makeLinkTheClipboardRefuses();
    const write = Promise.withResolvers<void>();
    writeText.mockReturnValueOnce(write.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledTimes(2);

    rerender(<Harness {...DASHBOARD} datasetId={6} />);
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { url: newer } }),
    } as Response);
    refuseClipboard();
    await clickCopyLink();
    expect(screen.getByRole('textbox', { name: 'Share link' })).toHaveValue(newer);

    await act(async () => write.resolve());

    expect(screen.getByRole('textbox', { name: 'Share link' })).toHaveValue(newer);
    expect(screen.queryByText('Link copied!')).toBeNull();
  });

  it('keeps the field shut for a newer link that copied when a second-click copy of the old one is refused late', async () => {
    const { rerender } = await makeLinkTheClipboardRefuses();
    const write = Promise.withResolvers<void>();
    writeText.mockReturnValueOnce(write.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledTimes(2);

    rerender(<Harness {...DASHBOARD} datasetId={6} />);
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: { url: 'https://tellsight.example/share/n3w' } }),
    } as Response);
    await clickCopyLink();
    expect(screen.queryByRole('textbox')).toBeNull();

    await act(async () =>
      write.reject(new DOMException('Document is not focused.', 'NotAllowedError')),
    );

    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
