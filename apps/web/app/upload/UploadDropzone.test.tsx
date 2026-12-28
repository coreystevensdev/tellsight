import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, act } from '@testing-library/react';
import { UploadDropzone } from './UploadDropzone';

const mockLocationReplace = vi.fn();

// Mock XMLHttpRequest, the component uses it instead of fetch for progress tracking
class MockXHR {
  status = 200;
  responseText = '';
  withCredentials = false;
  readyState = 0;

  upload = { addEventListener: vi.fn() };
  addEventListener = vi.fn();
  open = vi.fn();
  send = vi.fn();
}

let xhrInstance: MockXHR;

const previewResponse = {
  data: {
    headers: ['date', 'amount', 'category'],
    sampleRows: [{ date: '2024-01-01', amount: '100', category: 'Food' }],
    rowCount: 42,
    validRowCount: 40,
    skippedRowCount: 2,
    fileName: 'test.csv',
    warnings: [],
    columnTypes: {},
    previewToken: 'signed-preview-token',
  },
};

beforeEach(() => {
  xhrInstance = new MockXHR();
  mockLocationReplace.mockClear();
  vi.stubGlobal(
    'XMLHttpRequest',
    vi.fn(function () {
      return xhrInstance;
    }),
  );
  vi.stubGlobal('location', { ...window.location, replace: mockLocationReplace });
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * userEvent.upload has a jsdom 28 incompatibility (FileList.item removed),
 * so we use fireEvent.change with a manually assigned files property.
 */
function simulateUpload(input: HTMLInputElement, file: File) {
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  fireEvent.change(input);
}

/** Wire XHR mock to resolve with a given status and body */
function mockXhrResponse(status: number, body: unknown) {
  xhrInstance.addEventListener = vi.fn((event: string, handler: () => void) => {
    if (event === 'load') {
      setTimeout(() => {
        xhrInstance.status = status;
        xhrInstance.responseText = JSON.stringify(body);
        handler();
      }, 0);
    }
  });
}

/** Upload a valid CSV file and wait for the XHR to complete */
async function uploadAndWaitForPreview() {
  mockXhrResponse(200, previewResponse);

  render(<UploadDropzone />);

  const validCsv = new File(
    ['date,amount,category\n2024-01-01,100,Food'],
    'test.csv',
    { type: 'text/csv' },
  );
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  simulateUpload(input, validCsv);

  await act(() => vi.advanceTimersByTimeAsync(10));

  await waitFor(() => {
    expect(screen.getByText(/40 rows detected/i)).toBeInTheDocument();
  });
}

describe('UploadDropzone', () => {
  it('renders default state with dropzone prompt', () => {
    render(<UploadDropzone />);

    // The dropzone has no aria-label, so its accessible name is its own visible
    // text (WCAG 2.5.3, see UploadDropzone.tsx). jsdom reports a touch device,
    // so that text is the mobile copy.
    expect(screen.getByRole('button', { name: /tap to select your csv file/i })).toBeInTheDocument();
    // jsdom exposes ontouchstart → isTouchDevice=true → mobile copy
    expect(screen.getByText(/tap to select your csv file/i)).toBeInTheDocument();
    expect(screen.getByText(/accepted: .csv up to 10mb/i)).toBeInTheDocument();
  });

  it('renders template download link with correct href in default state', () => {
    render(<UploadDropzone />);

    const link = screen.getByRole('link', { name: /download sample template/i });
    expect(link).toHaveAttribute('href', '/templates/sample-data.csv');
    expect(link).toHaveAttribute('download', 'sample-data.csv');
  });

  it('renders template download link in error state', async () => {
    render(<UploadDropzone />);

    const bigFile = new File(['x'.repeat(11 * 1024 * 1024)], 'huge.csv', { type: 'text/csv' });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, bigFile);

    await waitFor(() => {
      expect(screen.getByText(/file size exceeds 10mb/i)).toBeInTheDocument();
    });

    const links = screen.getAllByRole('link', { name: /download sample template/i });
    const errorLink = links.find((l) => l.closest('[role="alert"]'));
    expect(errorLink).toHaveAttribute('href', '/templates/sample-data.csv');
    expect(errorLink).toHaveAttribute('download', 'sample-data.csv');
  });

  it('has accessible file input hidden from tab order', () => {
    render(<UploadDropzone />);

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).toHaveAttribute('accept', '.csv');
    expect(input).toHaveAttribute('aria-hidden', 'true');
    expect(input).toHaveAttribute('tabindex', '-1');
  });

  it('shows error for oversized file (client-side validation)', async () => {
    render(<UploadDropzone />);

    const bigFile = new File(['x'.repeat(11 * 1024 * 1024)], 'huge.csv', { type: 'text/csv' });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, bigFile);

    await waitFor(() => {
      expect(screen.getByText(/file size exceeds 10mb/i)).toBeInTheDocument();
    });
  });

  it('shows error for non-CSV file type', async () => {
    render(<UploadDropzone />);

    const jsonFile = new File(['{}'], 'data.json', { type: 'application/json' });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, jsonFile);

    await waitFor(() => {
      expect(screen.getByText(/we expected a .csv file/i)).toBeInTheDocument();
    });
  });

  it('shows error for empty file', async () => {
    render(<UploadDropzone />);

    const emptyFile = new File([], 'empty.csv', { type: 'text/csv' });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, emptyFile);

    await waitFor(() => {
      expect(screen.getByText(/this file appears to be empty/i)).toBeInTheDocument();
    });
  });

  it('transitions to processing state on valid file', async () => {
    render(<UploadDropzone />);

    const validCsv = new File(
      ['date,amount,category\n2024-01-01,100,Food'],
      'test.csv',
      { type: 'text/csv' },
    );
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, validCsv);

    await waitFor(() => {
      expect(screen.getByText(/validating your data/i)).toBeInTheDocument();
    });

    expect(xhrInstance.open).toHaveBeenCalledWith('POST', '/api/datasets');
    expect(xhrInstance.withCredentials).toBe(true);
    expect(xhrInstance.send).toHaveBeenCalled();
  });

  it('shows server error when XHR returns 400', async () => {
    mockXhrResponse(400, {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'We expected a "date" column but could not find one.',
        details: {
          errors: [{ column: 'date', message: 'We expected a "date" column.' }],
        },
      },
    });

    render(<UploadDropzone />);

    const validCsv = new File(
      ['date,amount,category\n2024-01-01,100,Food'],
      'test.csv',
      { type: 'text/csv' },
    );
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, validCsv);

    await act(() => vi.advanceTimersByTimeAsync(10));

    await waitFor(() => {
      expect(screen.getByText(/we expected a "date" column but could not find one/i)).toBeInTheDocument();
    });

    expect(screen.getByText(/validation failed/i)).toBeInTheDocument();
  });

  // FR12: the flow has to survive a rejected file. Every other test here drives
  // a single upload to one terminal state; this is the round trip, which is the
  // thing the requirement actually promises.
  describe('correct-and-resubmit round trip (FR12)', () => {
    it('recovers in place when a rejected file is followed by a good one', async () => {
      mockXhrResponse(400, {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'We expected a "date" column but could not find one.',
          details: { errors: [{ column: 'date', message: 'We expected a "date" column.' }] },
        },
      });

      render(<UploadDropzone />);
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;

      simulateUpload(input, new File(['amount,category\n100,Food'], 'broken.csv', { type: 'text/csv' }));
      await act(() => vi.advanceTimersByTimeAsync(10));

      await waitFor(() => {
        expect(screen.getByText(/could not find one/i)).toBeInTheDocument();
      });
      expect(screen.getByText(/last attempt: broken\.csv/i)).toBeInTheDocument();

      // Same mounted component, no reload: the user fixes the file and picks again.
      mockXhrResponse(200, previewResponse);
      simulateUpload(input, new File(['date,amount,category\n2024-01-01,100,Food'], 'fixed.csv', { type: 'text/csv' }));
      await act(() => vi.advanceTimersByTimeAsync(10));

      await waitFor(() => {
        expect(screen.getByText(/40 rows detected/i)).toBeInTheDocument();
      });

      expect(screen.queryByText(/could not find one/i)).not.toBeInTheDocument();
      expect(mockLocationReplace).not.toHaveBeenCalled();
    });

    it('accepts another file after cancelling a preview', async () => {
      await uploadAndWaitForPreview();

      fireEvent.click(screen.getByText('Cancel'));
      await waitFor(() => {
        expect(screen.queryByRole('table')).not.toBeInTheDocument();
      });

      // Backing out of a preview must not end the flow. "Last attempt" only
      // renders in the error state, so the observable promise here is that the
      // dropzone still takes a file rather than needing a reload.
      mockXhrResponse(200, previewResponse);
      const input = document.querySelector('input[type="file"]') as HTMLInputElement;
      simulateUpload(input, new File(['date,amount,category\n2024-02-01,200,Rent'], 'second.csv', { type: 'text/csv' }));
      await act(() => vi.advanceTimersByTimeAsync(10));

      await waitFor(() => {
        expect(screen.getByText(/40 rows detected/i)).toBeInTheDocument();
      });
      expect(mockLocationReplace).not.toHaveBeenCalled();
    });
  });

  it('shows preview with CsvPreview on successful upload', async () => {
    await uploadAndWaitForPreview();

    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /upload 40 rows/i })).toBeInTheDocument();
    expect(screen.getByText('Cancel')).toBeInTheDocument();
  });

  it('retries the upload once after a silent refresh when the access token expired', async () => {
    let xhrCallCount = 0;
    vi.stubGlobal(
      'XMLHttpRequest',
      vi.fn(function () {
      const inst = new MockXHR();
      xhrCallCount++;
      const isFirstCall = xhrCallCount === 1;
      inst.addEventListener = vi.fn((event: string, handler: () => void) => {
        if (event === 'load') {
          setTimeout(() => {
            inst.status = isFirstCall ? 401 : 200;
            inst.responseText = JSON.stringify(
              isFirstCall
                ? { error: { code: 'UNAUTHENTICATED', message: 'Missing access token' } }
                : previewResponse,
            );
            handler();
          }, 0);
        }
      });
      return inst;
    }));

    const mockFetch = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', mockFetch);

    render(<UploadDropzone />);

    const validCsv = new File(['date,amount,category\n2024-01-01,100,Food'], 'test.csv', { type: 'text/csv' });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, validCsv);

    await act(() => vi.advanceTimersByTimeAsync(10));
    await act(() => vi.advanceTimersByTimeAsync(10));

    await waitFor(() => {
      expect(screen.getByText(/40 rows detected/i)).toBeInTheDocument();
    });

    expect(xhrCallCount).toBe(2);
    expect(mockFetch).toHaveBeenCalledWith('/api/auth/refresh', expect.objectContaining({ method: 'POST' }));
  });

  it('surfaces the original error when the silent refresh itself fails', async () => {
    mockXhrResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'Missing access token' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));

    render(<UploadDropzone />);

    const validCsv = new File(['date,amount,category\n2024-01-01,100,Food'], 'test.csv', { type: 'text/csv' });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, validCsv);

    await act(() => vi.advanceTimersByTimeAsync(10));

    await waitFor(() => {
      expect(screen.getByText(/missing access token/i)).toBeInTheDocument();
    });
  });

  it('does not call the reader signed out when the session renewal is rate limited', async () => {
    mockXhrResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'Missing access token' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 429 }));

    render(<UploadDropzone />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, new File(['date,amount,category\n2024-01-01,100,Food'], 'test.csv', { type: 'text/csv' }));
    await act(() => vi.advanceTimersByTimeAsync(10));

    expect(await screen.findByText(/couldn't renew your session just now/i)).toBeInTheDocument();
    expect(screen.queryByText(/missing access token/i)).not.toBeInTheDocument();
  });

  it('says to try again when the reply is not JSON, as a proxy error page is not', async () => {
    xhrInstance.addEventListener = vi.fn((event: string, handler: () => void) => {
      if (event !== 'load') return;
      setTimeout(() => {
        xhrInstance.status = 502;
        xhrInstance.responseText = '<html>502 Bad Gateway</html>';
        handler();
      }, 0);
    });

    render(<UploadDropzone />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, new File(['date,amount,category\n2024-01-01,100,Food'], 'test.csv', { type: 'text/csv' }));
    await act(() => vi.advanceTimersByTimeAsync(10));

    expect(await screen.findByText(/something went wrong on our end\. try the upload again/i)).toBeInTheDocument();
    expect(screen.queryByText(/parse/i)).not.toBeInTheDocument();
  });

  it('opens file picker on Enter key', () => {
    render(<UploadDropzone />);

    const dropzone = screen.getByRole('button', { name: /tap to select your csv file/i });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(input, 'click');

    fireEvent.keyDown(dropzone, { key: 'Enter' });

    expect(clickSpy).toHaveBeenCalled();
  });

  it('opens file picker on Space key', () => {
    render(<UploadDropzone />);

    const dropzone = screen.getByRole('button', { name: /tap to select your csv file/i });
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(input, 'click');

    fireEvent.keyDown(dropzone, { key: ' ' });

    expect(clickSpy).toHaveBeenCalled();
  });

  it('keeps drag-hover active until every nested drag target has left', () => {
    render(<UploadDropzone />);

    const dropzone = screen.getByRole('button', { name: /tap to select your csv file/i });
    fireEvent.dragEnter(dropzone);
    fireEvent.dragEnter(dropzone);

    expect(screen.getByText('Drop to upload')).toBeInTheDocument();

    fireEvent.dragLeave(dropzone);
    expect(screen.getByText('Drop to upload')).toBeInTheDocument();

    fireEvent.dragLeave(dropzone);
    expect(screen.getByText(/tap to select your csv file/i)).toBeInTheDocument();
  });

  it('starts uploading the first file dropped onto the dropzone', async () => {
    render(<UploadDropzone />);

    const dropzone = screen.getByRole('button', { name: /tap to select your csv file/i });
    const file = new File(
      ['date,amount,category\n2024-01-01,100,Food'],
      'dropped.csv',
      { type: 'text/csv' },
    );

    fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByText(/validating your data/i)).toBeInTheDocument();
    });
    expect(xhrInstance.open).toHaveBeenCalledWith('POST', '/api/datasets');
    expect(xhrInstance.send).toHaveBeenCalled();
  });

  it('retains file name reference after error', async () => {
    render(<UploadDropzone />);

    const bigFile = new File(
      ['x'.repeat(11 * 1024 * 1024)],
      'quarterly-report.csv',
      { type: 'text/csv' },
    );
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, bigFile);

    await waitFor(() => {
      expect(screen.getByText(/last attempt: quarterly-report.csv/i)).toBeInTheDocument();
    });
  });

  it('shows warnings in preview state', async () => {
    mockXhrResponse(200, {
      data: {
        ...previewResponse.data,
        rowCount: 10,
        validRowCount: 8,
        skippedRowCount: 2,
        warnings: ['2 rows had invalid dates and were skipped.'],
      },
    });

    render(<UploadDropzone />);

    const validCsv = new File(
      ['date,amount,category\n2024-01-01,100,Food'],
      'test.csv',
      { type: 'text/csv' },
    );
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    simulateUpload(input, validCsv);

    await act(() => vi.advanceTimersByTimeAsync(10));

    await waitFor(() => {
      expect(screen.getByText(/2 rows had invalid dates/i)).toBeInTheDocument();
    });
  });

  describe('confirm flow', () => {
    it('transitions to success state after confirm', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: { datasetId: 1, rowCount: 40 } }),
      }));

      await uploadAndWaitForPreview();

      fireEvent.click(screen.getByRole('button', { name: /upload 40 rows/i }));

      await waitFor(() => {
        expect(screen.getByText(/40 transactions uploaded/i)).toBeInTheDocument();
      });

      expect(screen.getByText(/redirecting to dashboard/i)).toBeInTheDocument();
    });

    it('redirects to /dashboard after countdown', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: { datasetId: 1, rowCount: 40 } }),
      }));

      await uploadAndWaitForPreview();

      fireEvent.click(screen.getByRole('button', { name: /upload 40 rows/i }));

      await waitFor(() => {
        expect(screen.getByText(/40 transactions uploaded/i)).toBeInTheDocument();
      });

      // shouldAdvanceTime auto-ticks, so just wait for the redirect to fire.
      // A hard navigation, not router.push()+refresh(), the Router Cache can
      // still serve /dashboard's pre-upload payload regardless of push/refresh
      // ordering, so this bypasses it entirely.
      await waitFor(() => {
        expect(mockLocationReplace).toHaveBeenCalledWith('/dashboard');
      }, { timeout: 5000 });
    });

    it('shows error state when confirm fails', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({
          error: { message: 'Database connection failed.' },
        }),
      }));

      await uploadAndWaitForPreview();

      fireEvent.click(screen.getByRole('button', { name: /upload 40 rows/i }));

      await waitFor(() => {
        expect(screen.getByText(/database connection failed/i)).toBeInTheDocument();
      });
    });

    it.each([
      ['the connection drops', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['the reply is not JSON', () => Promise.resolve(new Response('<html>502</html>', { status: 502 }))],
    ])('does not claim to know whether the data was saved when %s', async (_label, reply) => {
      vi.stubGlobal('fetch', vi.fn(reply));

      await uploadAndWaitForPreview();

      fireEvent.click(screen.getByRole('button', { name: /upload 40 rows/i }));

      await waitFor(() => {
        expect(screen.getByText(/we can't tell whether your data was saved/i)).toBeInTheDocument();
      });
    });

    it('retries the confirm request once after a silent refresh on 401', async () => {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({ error: { message: 'Missing access token' } }) })
        .mockResolvedValueOnce({ ok: true, status: 200 })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ data: { datasetId: 1, rowCount: 40 } }) });
      vi.stubGlobal('fetch', mockFetch);

      await uploadAndWaitForPreview();

      fireEvent.click(screen.getByRole('button', { name: /upload 40 rows/i }));

      await waitFor(() => {
        expect(screen.getByText(/40 transactions uploaded/i)).toBeInTheDocument();
      });

      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(mockFetch).toHaveBeenNthCalledWith(2, '/api/auth/refresh', expect.objectContaining({ method: 'POST' }));
    });

    it('sends file and previewToken as FormData to /api/datasets/confirm', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: { datasetId: 1, rowCount: 40 } }),
      });
      vi.stubGlobal('fetch', mockFetch);

      await uploadAndWaitForPreview();

      fireEvent.click(screen.getByRole('button', { name: /upload 40 rows/i }));

      await waitFor(() => {
        expect(mockFetch).toHaveBeenCalledWith(
          '/api/datasets/confirm',
          expect.objectContaining({ method: 'POST', credentials: 'include' }),
        );
      });

      const callArgs = mockFetch.mock.calls[0]!;
      const formData = callArgs[1].body as FormData;
      expect(formData).toBeInstanceOf(FormData);
      expect(formData.get('previewToken')).toBe('signed-preview-token');
    });
  });

  describe('cancel flow', () => {
    it('returns to default state when cancel clicked', async () => {
      await uploadAndWaitForPreview();

      fireEvent.click(screen.getByText('Cancel'));

      await waitFor(() => {
        expect(screen.getByRole('button', { name: /tap to select your csv file/i })).toBeInTheDocument();
      });
    });
  });
});
