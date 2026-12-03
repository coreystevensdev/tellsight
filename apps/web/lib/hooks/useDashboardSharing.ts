'use client';

import { useCallback, useEffect, type RefObject } from 'react';

import { useCreateShareLink } from '@/lib/hooks/useCreateShareLink';
import { useExportPdf } from '@/lib/hooks/useExportPdf';
import { useShareInsight } from '@/lib/hooks/useShareInsight';

export function useDashboardSharing(
  captureRef: RefObject<HTMLDivElement | null>,
  datasetId: number | null,
  summary?: string,
  summaryStaleAt?: string | null,
) {
  const {
    status: shareStatus,
    generatePng,
    downloadPng,
    copyToClipboard,
  } = useShareInsight(captureRef);
  const {
    status: linkStatus,
    shareUrl,
    clipboardFailed,
    createLink,
    retryClipboard,
    forgetLink,
  } = useCreateShareLink();
  const { status: pdfStatus, exportPdf } = useExportPdf(captureRef);
  const uncopiedLink = clipboardFailed ? shareUrl : null;

  // A share snapshots one summary, so its link goes when that summary changes or goes stale.
  useEffect(() => {
    forgetLink();
  }, [datasetId, summary, summaryStaleAt, forgetLink]);

  const copyLink = useCallback(async () => {
    // The share row exists already, so a second click copies it rather than making another.
    if (uncopiedLink) return retryClipboard(uncopiedLink);
    if (datasetId == null) return false;
    return createLink(datasetId);
  }, [uncopiedLink, datasetId, createLink, retryClipboard]);

  return {
    shareStatus,
    generatePng,
    downloadPng,
    copyToClipboard,
    copyLink,
    linkStatus,
    uncopiedLink,
    exportPdf,
    pdfStatus,
  };
}
