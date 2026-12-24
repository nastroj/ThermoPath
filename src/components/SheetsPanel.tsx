import { useEffect, useState } from 'react';
import type { MachineSettings, PartContour } from '../types/cad';
import { generateDxfExport, generatePltExport, triggerTextDownload } from '../core/exporters';
import { splitIntoSheets } from '../core/sheets';

type Result = Awaited<ReturnType<typeof splitIntoSheets>>;
const button = 'px-3 py-2 text-xs font-medium rounded-md border border-slate-300 bg-white hover:bg-slate-100 disabled:text-slate-400';

export function SheetsPanel({ parts, settings }: { parts: PartContour[]; settings: MachineSettings }) {
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => setResult(null), [parts, settings]);

  const build = async () => {
    setBusy(true);
    setError('');
    try {
      setResult(await splitIntoSheets(parts, settings));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not build sheets.');
    }
    setBusy(false);
  };

  return (
    <div className="p-3.5 bg-white border border-slate-200 rounded-md text-xs space-y-2">
      <p className="font-semibold">Parts do not fit on one sheet?</p>
      <button type="button" className={button} disabled={busy} onClick={build}>
        {busy ? 'Nesting…' : 'Split into sheets'}
      </button>
      {error && <p className="text-red-700">{error}</p>}
      {result?.sheets.map((sheet, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <span>
            Sheet {i + 1}: {sheet.parts.length} part(s){sheet.blocked ? ', blocked by path checks' : ''}
          </span>
          <button type="button" className={button} disabled={sheet.blocked}
            onClick={() => triggerTextDownload(generatePltExport(sheet.parts, sheet.toolpath, settings), `thermopath_sheet${i + 1}.plt`, 'application/vnd.hp-hpgl')}>
            PLT
          </button>
          <button type="button" className={button} disabled={sheet.blocked}
            onClick={() => triggerTextDownload(generateDxfExport(sheet.parts, sheet.toolpath, settings), `thermopath_sheet${i + 1}.dxf`, 'application/dxf')}>
            DXF
          </button>
        </div>
      ))}
      {result && result.tooBig.length > 0 && (
        <p className="text-red-700">Too big for the bed: {result.tooBig.join(', ')}</p>
      )}
    </div>
  );
}
