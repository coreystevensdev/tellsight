'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, FileText, Link2, Loader2 } from 'lucide-react';

export type ShareStatus = 'idle' | 'generating' | 'done' | 'error';
export type LinkStatus = 'idle' | 'creating' | 'done' | 'no_summary' | 'signed_out' | 'error';
export type PdfStatus = 'idle' | 'generating' | 'done' | 'error';

export interface ShareOptionsProps {
  status: ShareStatus;
  // Like onCopy and onExportPdf below, resolves true only when it worked.
  onGenerate: () => Promise<boolean>;
  onDownload: () => void;
  onCopy: () => Promise<boolean>;
  // Resolves true only once the link is on the clipboard.
  onCopyLink?: () => Promise<boolean>;
  linkStatus?: LinkStatus;
  // Set only when the link was created and the clipboard refused it.
  uncopiedLink?: string | null;
  onExportPdf?: () => Promise<boolean>;
  pdfStatus?: PdfStatus;
}

type ActionFeedback = 'idle' | 'downloaded' | 'copied' | 'linked' | 'pdf';

const FEEDBACK_DURATION_MS = 2000;

export function ShareOptions({
  status,
  onDownload,
  onCopy,
  onGenerate,
  onCopyLink,
  linkStatus = 'idle',
  uncopiedLink = null,
  onExportPdf,
  pdfStatus = 'idle',
}: ShareOptionsProps) {
  const isGenerating = status === 'generating';
  const isLinking = linkStatus === 'creating';
  const [feedback, setFeedback] = useState<ActionFeedback>('idle');
  const [isImageUncopied, setIsImageUncopied] = useState(false);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const linkField = useRef<HTMLInputElement>(null);

  // The clipboard refused the link, so the reader copies it by hand from here.
  useEffect(() => {
    linkField.current?.focus();
  }, [uncopiedLink]);

  const showFeedback = useCallback((type: ActionFeedback) => {
    clearTimeout(feedbackTimer.current);
    setFeedback(type);
    feedbackTimer.current = setTimeout(() => setFeedback('idle'), FEEDBACK_DURATION_MS);
  }, []);

  useEffect(() => () => clearTimeout(feedbackTimer.current), []);

  const downloadImage = useCallback(async () => {
    setIsImageUncopied(false);
    if (!(await onGenerate())) return;
    onDownload();
    showFeedback('downloaded');
  }, [onGenerate, onDownload, showFeedback]);

  const copyImage = useCallback(async () => {
    setIsImageUncopied(false);
    if (!(await onGenerate())) return;
    if (await onCopy()) showFeedback('copied');
    else setIsImageUncopied(true);
  }, [onGenerate, onCopy, showFeedback]);

  const copyLink = useCallback(async () => {
    if (!onCopyLink) return;
    if (await onCopyLink()) showFeedback('linked');
  }, [onCopyLink, showFeedback]);

  const exportPdf = useCallback(async () => {
    if (!onExportPdf) return;
    if (await onExportPdf()) showFeedback('pdf');
  }, [onExportPdf, showFeedback]);

  const feedbackText: Record<Exclude<ActionFeedback, 'idle'>, string> = {
    downloaded: 'Downloaded!',
    copied: 'Copied to clipboard!',
    linked: 'Link copied!',
    pdf: 'PDF saved!',
  };

  return (
    <div className="flex flex-col gap-1 p-1">
      {isGenerating && (
        <div
          role="status"
          className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground"
          aria-live="polite"
        >
          <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          Generating image...
        </div>
      )}
      {pdfStatus === 'generating' && (
        <div
          role="status"
          className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground"
          aria-live="polite"
        >
          <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          Generating PDF...
        </div>
      )}
      {pdfStatus === 'error' && (
        <p className="px-3 py-2 text-sm text-destructive" role="status" aria-live="polite">
          Failed to generate PDF. Try again.
        </p>
      )}
      {isLinking && (
        <div
          role="status"
          className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground"
          aria-live="polite"
        >
          <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          Creating link...
        </div>
      )}
      {status === 'error' && (
        <p className="px-3 py-2 text-sm text-destructive" role="status" aria-live="polite">
          Failed to generate image. Try again.
        </p>
      )}
      {isImageUncopied && (
        <p className="px-3 py-2 text-xs text-warning" role="status" aria-live="polite">
          Your browser couldn&apos;t copy the image. Download it instead.
        </p>
      )}
      {linkStatus === 'signed_out' && (
        <p className="px-3 py-2 text-xs text-warning" role="status" aria-live="polite">
          You&apos;re signed out. Sign in, then create the link.
        </p>
      )}
      {linkStatus === 'error' && (
        <p className="px-3 py-2 text-sm text-destructive" role="status" aria-live="polite">
          Failed to create link. Try again.
        </p>
      )}
      {linkStatus === 'no_summary' && (
        <p className="px-3 py-2 text-xs text-warning" role="status" aria-live="polite">
          A link needs a saved, up-to-date summary. This one is still saving, was never saved, or is
          out of date.
        </p>
      )}
      {uncopiedLink && (
        <div className="flex flex-col gap-1.5 px-3 py-2">
          <p className="text-xs text-warning" role="status" aria-live="polite">
            Link created but clipboard unavailable, copy it from here.
          </p>
          <input
            ref={linkField}
            type="text"
            readOnly
            value={uncopiedLink}
            aria-label="Share link"
            onFocus={(e) => {
              const field = e.currentTarget;
              field.select();
              // select() alone selects nothing on iOS Safari.
              field.setSelectionRange(0, field.value.length);
            }}
            className="w-full rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </div>
      )}
      {feedback !== 'idle' && (
        <p
          className="px-3 py-1.5 text-xs font-medium text-success"
          role="status"
          aria-live="polite"
        >
          {feedbackText[feedback]}
        </p>
      )}
      {onCopyLink && (
        <button
          type="button"
          className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          onClick={copyLink}
          disabled={isLinking}
          aria-label="Copy link"
        >
          {feedback === 'linked' ? (
            <Check className="h-4 w-4 text-success" aria-hidden="true" />
          ) : (
            <Link2 className="h-4 w-4" aria-hidden="true" />
          )}
          Copy link
        </button>
      )}
      <button
        type="button"
        className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        onClick={downloadImage}
        disabled={isGenerating}
        aria-label="Download PNG"
      >
        {feedback === 'downloaded' ? (
          <Check className="h-4 w-4 text-success" aria-hidden="true" />
        ) : (
          <Download className="h-4 w-4" aria-hidden="true" />
        )}
        Download PNG
      </button>
      <button
        type="button"
        className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        onClick={copyImage}
        disabled={isGenerating}
        aria-label="Copy to clipboard"
      >
        {feedback === 'copied' ? (
          <Check className="h-4 w-4 text-success" aria-hidden="true" />
        ) : (
          <Copy className="h-4 w-4" aria-hidden="true" />
        )}
        Copy image
      </button>
      {onExportPdf && (
        <>
          <div className="mx-2 my-1 border-t border-border" />
          <button
            type="button"
            className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            onClick={exportPdf}
            disabled={pdfStatus === 'generating'}
            aria-label="Download PDF report"
          >
            {feedback === 'pdf' ? (
              <Check className="h-4 w-4 text-success" aria-hidden="true" />
            ) : (
              <FileText className="h-4 w-4" aria-hidden="true" />
            )}
            Download PDF
          </button>
        </>
      )}
    </div>
  );
}
