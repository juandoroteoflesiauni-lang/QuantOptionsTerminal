import { useEffect, useState } from 'react';
import { requestDetailVolatility, type DetailVolatilityStatus } from './liveRuntimeBridge';

type Result = { readonly key: string; readonly status: DetailVolatilityStatus };

/** Accept only the US key confirmed by the terminal's options universe. */
export function useDetailVolatility(optionKey: string | undefined): DetailVolatilityStatus | 'loading' {
  const [result, setResult] = useState<Result | null>(null);
  useEffect(() => {
    setResult(null);
    if (!optionKey) return;
    const controller = new AbortController();
    const { signal } = controller;
    void requestDetailVolatility(optionKey, signal).then(status => {
      if (!signal.aborted) setResult({ key: optionKey, status });
    }).catch(() => {
      if (!signal.aborted) setResult({ key: optionKey, status: 'unavailable' });
    });
    return () => controller.abort();
  }, [optionKey]);
  if (!optionKey) return 'unsupported';
  return result?.key === optionKey ? result.status : 'loading';
}
