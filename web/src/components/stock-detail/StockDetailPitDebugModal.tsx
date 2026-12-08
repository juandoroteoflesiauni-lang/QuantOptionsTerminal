import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';

export interface StockDetailPitDebugModalProps {
  readonly open: boolean;
  readonly ticker: string;
  readonly payload: Record<string, unknown>;
  readonly onClose: () => void;
}

export const StockDetailPitDebugModal: React.FC<StockDetailPitDebugModalProps> = ({
  open,
  ticker,
  payload,
  onClose,
}) => {
  const [copied, setCopied] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  const formattedJson = useMemo(() => {
    if (!open) return '';
    return JSON.stringify(payload, null, 2);
  }, [open, payload]);

  useEffect(() => {
    if (!open) {
      setCopied(false);
      return;
    }
    closeButtonRef.current?.focus();
  }, [open]);

  if (!open) return null;

  const handleCopy = async (): Promise<void> => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(formattedJson);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      }
    } catch {
      setCopied(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Payload técnico PIT · ${ticker}`}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
    >
      <div className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-[12px] border border-[#222940] bg-[#10131E] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#222940] px-4 py-2.5">
          <div className="flex items-center gap-2">
            <span className="font-mono-num text-[12px] font-bold text-[#8B7CF6]">&lt;/&gt;</span>
            <span className="text-[12px] font-semibold text-[#F3F3F9]">
              Payload Técnico PIT · {ticker}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1.5 rounded-[6px] border border-[#222940] bg-[#151928] px-2.5 py-1 text-[11px] font-medium text-[#E2E8F0] transition-colors hover:border-[#8B7CF6] cursor-pointer"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-[#2EDC7E]" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Copiado' : 'Copiar JSON'}
            </button>
            <button
              ref={closeButtonRef}
              type="button"
              aria-label="Cerrar modal de payload PIT"
              onClick={onClose}
              className="rounded p-1 text-[#9CA3AF] transition-colors hover:bg-[#151928] hover:text-white cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <pre className="overflow-auto bg-[#090B12] p-4 font-mono-num text-[11px] leading-relaxed text-[#34D399] select-text">
          {formattedJson}
        </pre>
      </div>
    </div>
  );
};
