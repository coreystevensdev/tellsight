import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

import { ShareOptions, type ShareOptionsProps } from './ShareOptions';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function noop() {}

const LINK = 'https://tellsight.example/share/k3y';

function renderCopyLink(
  onCopyLink: () => Promise<boolean>,
  props: Pick<ShareOptionsProps, 'linkStatus' | 'uncopiedLink'> = {},
) {
  return render(
    <ShareOptions
      status="idle"
      onGenerate={noop}
      onDownload={noop}
      onCopy={noop}
      onCopyLink={onCopyLink}
      {...props}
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
    renderCopyLink(vi.fn().mockResolvedValue(false), { linkStatus: 'no_summary' });

    // Only the link needs a saved summary, the image and PDF below still work.
    expect(
      screen.getByText(
        'A link needs a saved, up-to-date summary. This one is still saving, was never saved, or is out of date.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/failed to create link/i)).toBeNull();
  });

  it('shows the link itself when the clipboard refuses it', () => {
    renderCopyLink(vi.fn().mockResolvedValue(false), { uncopiedLink: LINK });

    const field = screen.getByRole('textbox', { name: 'Share link' });
    expect(field).toHaveValue(LINK);
    expect(field).toHaveAttribute('readonly');
    // The URL bar shows the dashboard, which needs a login, so it is no place to copy from.
    expect(screen.queryByText(/url bar/i)).toBeNull();
  });

  it('selects the whole link when the field takes focus', () => {
    renderCopyLink(vi.fn().mockResolvedValue(false), { uncopiedLink: LINK });

    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Share link' });
    fireEvent.focus(field);

    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(LINK.length);
  });

  it('moves focus to the link and selects it when the clipboard refuses it', () => {
    // jsdom's select() selects the text by itself, so only a call shows the iOS path ran.
    const setSelectionRange = vi.spyOn(HTMLInputElement.prototype, 'setSelectionRange');
    const onCopyLink = vi.fn().mockResolvedValue(false);
    const { rerender } = renderCopyLink(onCopyLink);

    rerender(
      <ShareOptions
        status="idle"
        onGenerate={noop}
        onDownload={noop}
        onCopy={noop}
        onCopyLink={onCopyLink}
        uncopiedLink={LINK}
      />,
    );

    expect(screen.getByRole('textbox', { name: 'Share link' })).toHaveFocus();
    expect(setSelectionRange).toHaveBeenCalledWith(0, LINK.length);
  });

  it('offers no field when the link reached the clipboard', () => {
    renderCopyLink(vi.fn().mockResolvedValue(true));

    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
