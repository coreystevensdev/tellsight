'use client';

import { useCallback, type RefObject } from 'react';

import { useCreateShareLink } from '@/lib/hooks/useCreateShareLink';
import { useExportPdf } from '@/lib/hooks/useExportPdf';
import { useShareInsight } from '@/lib/hooks/useShareInsight';

export function useDashboardSharing(
  captureRef: RefObject<HTMLDivElement | null>,
  datasetId: number | null,
) {
  const {
    status: shareStatus,
    generatePng,
    downloadPng,
    copyToClipboard,
  } = useShareInsight(captureRef);
  const { status: linkStatus, shareUrl, clipboardFailed, createLink } = useCreateShareLink();
  const { status: pdfStatus, exportPdf } = useExportPdf(captureRef);

  const copyLink = useCallback(async () => {
    if (datasetId == null) return false;
    return createLink(datasetId);
  }, [datasetId, createLink]);

  return {
    shareStatus,
    generatePng,
    downloadPng,
    copyToClipboard,
    copyLink,
    linkStatus,
    uncopiedLink: clipboardFailed ? shareUrl : null,
    exportPdf,
    pdfStatus,
  };
}
