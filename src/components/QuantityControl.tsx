import { useState } from 'react';

const input = 'w-full px-2 py-1 text-xs font-mono bg-white border border-slate-200 rounded min-h-[44px]';

/** Turns "pieces needed" into cut copies, allowing for 1–3 stacked boards. */
export function QuantityControl({ onAdd }: { onAdd: (copies: number) => void }) {
  const [pieces, setPieces] = useState(1);
  const [boards, setBoards] = useState(1);
  const cuts = Math.ceil(pieces / boards);
  return (
    <div className="space-y-1.5 text-[11px] text-slate-500">
      <div className="grid grid-cols-2 gap-2">
        <label>
          Pieces needed
          <input type="number" min={1} max={300} value={pieces} className={input}
            onChange={(e) => setPieces(Math.max(1, Math.min(300, Math.round(Number(e.target.value)) || 1)))} />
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
      <p>
        {cuts} cutting position{cuts === 1 ? '' : 's'} × {boards} stacked board{boards === 1 ? '' : 's'} = {cuts * boards} pieces.
      </p>
      <button type="button" disabled={cuts < 2} onClick={() => onAdd(cuts - 1)}
        className="w-full py-1.5 text-xs bg-white border border-slate-200 rounded text-slate-700 hover:bg-slate-100 disabled:text-slate-400">
        {cuts < 2 ? 'No extra copies needed' : `Set quantity to ${cuts} cutting positions`}
      </button>
    </div>
  );
}
