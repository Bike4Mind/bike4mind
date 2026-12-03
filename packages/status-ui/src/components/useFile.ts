import { useEffect, useState } from 'react';
import { parseSourceFile, type ParsedPublicFile } from '@bike4mind/common/status';
import type { StatusDataSource } from '../dataSource';

export type FileState<D> =
  { status: 'loading' } | { status: 'ok'; data: D } | { status: 'missing' } | { status: 'error' };

/** Loads one file, optionally polling it. A 404 is "missing"; anything else that fails is "error". */
export function useFile<K extends 'incident' | 'archive'>(
  source: StatusDataSource,
  kind: K,
  path: string | null,
  pollMs = 0
): FileState<Extract<ParsedPublicFile<K>, { ok: true }>['data']> {
  type Data = Extract<ParsedPublicFile<K>, { ok: true }>['data'];
  const [state, setState] = useState<FileState<Data>>({ status: 'loading' });

  useEffect(() => {
    if (!path) {
      setState({ status: 'missing' });
      return;
    }
    setState({ status: 'loading' });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const response = await source.fetchFile(path, controller.signal);
      if (controller.signal.aborted) return;
      const parsed = parseSourceFile(kind, response);
      if (parsed.ok) setState({ status: 'ok', data: parsed.data as Data });
      else if (response?.status === 404) setState({ status: 'missing' });
      else setState(current => (current.status === 'ok' ? current : { status: 'error' }));
      if (pollMs > 0) timer = setTimeout(() => void load(), pollMs);
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [source, kind, path, pollMs]);

  return state;
}
