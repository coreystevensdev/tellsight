import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

import { ShareOptions, type LinkStatus } from './ShareOptions';

afterEach(cleanup);

async function noop() {}

function renderCopyLink(onCopyLink: () => Promise<boolean>, linkStatus?: LinkStatus) {
  render(
    <ShareOptions
      status="idle"
      onGenerate={noop}
      onDownload={noop}
      onCopy={noop}
      onCopyLink={onCopyLink}
      linkStatus={linkStatus}
    />,
  );
}

describe('ShareOptions, copy link', () => {
  it('says the link was copied once it is on the clipboard', async () => {
    renderCopyLink(vi.fn().mockResolvedValue(true));

    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));

    expect(await screen.findByText('Link copied!')).toBeTruthy();
  });

  it('does not say the link was copied when it was not', async () => {
    const onCopyLink = vi.fn().mockResolvedValue(false);
    renderCopyLink(onCopyLink);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    });

    expect(onCopyLink).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Link copied!')).toBeNull();
  });

  it('explains a summary with no current saved copy instead of offering a retry', () => {
    renderCopyLink(vi.fn().mockResolvedValue(false), 'no_summary');

    expect(
      screen.getByText('This summary is out of date or was not saved, so it cannot be shared.'),
    ).toBeTruthy();
    expect(screen.queryByText(/failed to create link/i)).toBeNull();
  });
});
