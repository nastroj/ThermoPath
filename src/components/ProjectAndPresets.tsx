import { useRef, useState } from 'react';
import type { MachineSettings } from '../types/cad';
import { triggerTextDownload } from '../core/exporters';
import { loadJob, loadMachineSettings, saveJob, saveMachineSettings } from '../core/storage';

type Preset = { name: string; kerfWidthMm: number; feedRateMmPerSec: number; clearanceMm: number };
const KEY = 'thermopath_material_presets_v1';
const box =
  'inline-flex items-center justify-center min-h-[40px] sm:min-h-[34px] px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-100 hover:text-slate-900 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600';

function loadPresets(): Preset[] {
  try {
    const list = JSON.parse(window.localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function ProjectAndPresets({ settings, onApply }: {
  settings: MachineSettings;
  onApply: (patch: Partial<MachineSettings>) => void;
}) {
  const [presets, setPresets] = useState(loadPresets);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const store = (list: Preset[]) => {
    setPresets(list);
    try {
      window.localStorage.setItem(KEY, JSON.stringify(list));
    } catch {
      setError('This browser could not save the preset.');
    }
  };

  const openProject = async (file: File) => {
    try {
      const data = JSON.parse(await file.text());
      const valid = Array.isArray(data.parts) && data.parts.every(
        (p: any) => p?.id && Array.isArray(p.localPoints) && p.transform && Array.isArray(p.corners),
      );
      if (!valid || !data.settings) throw new Error();
      saveMachineSettings(data.settings);
      saveJob(data.parts);
      window.location.reload();
    } catch {
      setError('That is not a ThermoPath project file.');
    }
  };

  return (
    <div className="space-y-2 text-[11px] text-slate-600">
      <span className="font-medium text-slate-700 block">Material presets</span>
      {presets.map((p) => (
        <div key={p.name} className="flex items-stretch gap-1.5">
          <button
            type="button"
            className={`${box} flex-1 min-w-0 justify-start text-left font-normal leading-snug tabular-nums`}
            onClick={() => onApply({ kerfWidthMm: p.kerfWidthMm, feedRateMmPerSec: p.feedRateMmPerSec, clearanceMm: p.clearanceMm })}
          >
            {p.name}: kerf {p.kerfWidthMm}, {Math.round(p.feedRateMmPerSec * 6)} cm/min, gap {p.clearanceMm}
          </button>
          <button
            type="button"
            className={`${box} w-10 sm:w-[34px] px-0 shrink-0 text-sm text-slate-500 hover:text-red-700 hover:border-red-200 hover:bg-red-50`}
            aria-label={`Delete preset ${p.name}`}
            title={`Delete preset ${p.name}`}
            onClick={() => store(presets.filter((x) => x.name !== p.name))}
          >
            ×
          </button>
        </div>
      ))}
      <div className="flex items-stretch gap-1.5">
        <input
          value={name}
          placeholder="Material name"
          className="min-h-[40px] sm:min-h-[34px] px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-md flex-1 min-w-0 focus:outline-none focus:ring-2 focus:ring-blue-600"
          onChange={(e) => setName(e.target.value)}
        />
        <button
          type="button"
          className={`${box} shrink-0 whitespace-nowrap disabled:opacity-50 disabled:hover:bg-white`}
          disabled={!name.trim()}
          onClick={() => {
            const { kerfWidthMm, feedRateMmPerSec, clearanceMm } = settings;
            store([...presets.filter((x) => x.name !== name.trim()), { name: name.trim(), kerfWidthMm, feedRateMmPerSec, clearanceMm }]);
            setName('');
          }}
        >
          Save preset
        </button>
      </div>
      <div className="flex items-stretch gap-1.5 pt-0.5">
        <button
          type="button"
          className={`${box} flex-1 whitespace-nowrap`}
          onClick={() => triggerTextDownload(JSON.stringify({ settings: loadMachineSettings(), parts: loadJob() }), 'thermopath_project.json', 'application/json')}
        >
          Save project
        </button>
        <button
          type="button"
          className={`${box} flex-1 whitespace-nowrap`}
          onClick={() => fileInputRef.current?.click()}
        >
          Open project
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".json"
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.[0]) {
              void openProject(e.target.files[0]);
              e.target.value = '';
            }
          }}
        />
      </div>
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}
