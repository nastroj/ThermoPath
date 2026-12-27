import { useState } from 'react';
import { NumericInput } from './NumericInput';

const input =
  'w-full mt-1 px-2 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded focus:outline-none focus:ring-1 focus:ring-blue-600';

/** Turns "pieces needed" into cut copies, allowing for 1–3 stacked boards. */
export function QuantityControl({ onAdd }: { onAdd: (copies: number) => void }) {
  const [pieces, setPieces] = useState(1);
  const [boards, setBoards] = useState(1);
  const cuts = Math.ceil(pieces / boards);
  return (
    <div className="space-y-2 border-t border-slate-200 pt-3 text-[11px] text-slate-500">
      <div className="text-[11px] font-medium text-slate-700">Quantity &amp; stack planner</div>
      <div className="grid grid-cols-2 gap-2">
        <label>
          Pieces needed
          <NumericInput
            min={1}
            max={300}
            step={1}
            round
            fallbackValue={1}
            value={pieces}
            className={input}
            onCommit={setPieces}
          />
        </label>
        <label>
          Stacked boards
          <select value={boards} className={input} onChange={(e) => setBoards(Number(e.target.value))}>
            <option value={1}>1</option>
            <option value={2}>2</option>
            <option value={3}>3</option>
          </select>
        </label>
      </div>
      <p className="tabular-nums">
        {cuts} cutting position{cuts === 1 ? '' : 's'} × {boards} stacked board{boards === 1 ? '' : 's'} = {cuts * boards} pieces.
      </p>
      <button
        type="button"
        disabled={cuts < 2}
        onClick={() => onAdd(cuts - 1)}
        className="w-full py-1.5 text-xs font-medium bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100 disabled:text-slate-400 transition-colors"
      >
        {cuts < 2 ? 'No extra copies needed' : `Set quantity to ${cuts} cutting positions`}
      </button>
    </div>
  );
}
