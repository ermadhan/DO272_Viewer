import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, Filter, RotateCcw } from 'lucide-react';
import { OsmTypeOption, toggleOsmTypeSelection } from '../services/osmFiltering';

interface OsmFeatureFilterProps {
  typeOptions: OsmTypeOption[];
  enabledTypes: string[] | null;
  onChangeEnabledTypes: (next: string[] | null) => void;
  showOsm: boolean;
  onEnsureOsmVisible: () => void;
}

export const OsmFeatureFilter: React.FC<OsmFeatureFilterProps> = ({
  typeOptions,
  enabledTypes,
  onChangeEnabledTypes,
  showOsm,
  onEnsureOsmVisible,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  if (typeOptions.length === 0) {
    return null;
  }

  const allTypes = typeOptions.map((opt) => opt.type);
  const activeCount = enabledTypes === null ? typeOptions.length : enabledTypes.length;
  const isFiltered = enabledTypes !== null;

  let summaryText = `All types (${typeOptions.length})`;
  if (enabledTypes !== null) {
    if (enabledTypes.length === 0) {
      summaryText = 'None selected';
    } else if (enabledTypes.length === 1) {
      const match = typeOptions.find((opt) => opt.type === enabledTypes[0]);
      summaryText = `${match?.label ?? enabledTypes[0]} only`;
    } else {
      summaryText = `${activeCount}/${typeOptions.length} types`;
    }
  }

  const handleToggleType = (type: string) => {
    if (!showOsm) {
      onEnsureOsmVisible();
    }
    onChangeEnabledTypes(toggleOsmTypeSelection(enabledTypes, allTypes, type));
  };

  const handleSelectOnly = (type: string) => {
    if (!showOsm) {
      onEnsureOsmVisible();
    }
    onChangeEnabledTypes([type]);
  };

  const handleSelectAll = () => {
    if (!showOsm) {
      onEnsureOsmVisible();
    }
    onChangeEnabledTypes(null);
  };

  const handleSelectNone = () => {
    onChangeEnabledTypes([]);
  };

  return (
    <div ref={containerRef} className="relative flex items-center gap-1.5">
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        aria-expanded={isOpen}
        aria-haspopup="true"
        className={`flex items-center gap-1.5 rounded border px-2 py-1 text-xs transition-colors cursor-pointer ${
          isFiltered
            ? 'border-pink-500/60 bg-pink-950/50 text-pink-200 hover:bg-pink-900/60'
            : 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
        }`}
        title="Filter supplemental OSM feature types independently of DO-272 layers"
      >
        <Filter className="h-3 w-3 text-pink-400" />
        <span>OSM Types: {summaryText}</span>
        <ChevronDown className={`h-3 w-3 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
      </button>

      {isFiltered && (
        <button
          type="button"
          onClick={handleSelectAll}
          className="flex items-center gap-1 rounded border border-slate-700 bg-slate-800/80 px-1.5 py-1 text-[11px] text-slate-300 hover:text-white hover:bg-slate-700 cursor-pointer"
          title="Show all supplemental OSM feature types"
        >
          <RotateCcw className="h-3 w-3" />
          <span>Reset</span>
        </button>
      )}

      {isOpen && (
        <div
          role="dialog"
          aria-label="Filter supplemental OSM feature types"
          className="absolute left-0 top-full mt-1.5 z-40 w-72 rounded-xl border border-slate-700 bg-slate-900/95 p-3 shadow-2xl backdrop-blur-md"
        >
          <div className="mb-2 flex items-center justify-between border-b border-slate-800 pb-2">
            <span className="font-semibold text-pink-300">Supplemental OSM Types</span>
            <div className="flex items-center gap-2 text-[11px]">
              <button
                type="button"
                onClick={handleSelectAll}
                className="text-pink-300 hover:text-pink-200 hover:underline cursor-pointer"
              >
                All
              </button>
              <span className="text-slate-600">|</span>
              <button
                type="button"
                onClick={handleSelectNone}
                className="text-slate-400 hover:text-slate-200 hover:underline cursor-pointer"
              >
                None
              </button>
            </div>
          </div>

          <div className="max-h-64 space-y-1 overflow-y-auto pr-0.5">
            {typeOptions.map((opt) => {
              const checked = enabledTypes === null || enabledTypes.includes(opt.type);
              return (
                <div
                  key={opt.type}
                  className={`group flex items-center justify-between rounded-lg px-2 py-1.5 transition-colors ${
                    checked ? 'bg-slate-800/40 hover:bg-slate-800/80' : 'opacity-65 hover:opacity-100 hover:bg-slate-800/40'
                  }`}
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => handleToggleType(opt.type)}
                      className="h-3.5 w-3.5 cursor-pointer rounded border-slate-600 bg-slate-950 text-pink-500 focus:ring-0"
                    />
                    <span className="h-2 w-2 shrink-0 rounded-xs bg-pink-400" />
                    <span className="truncate text-slate-200" title={`aeroway=${opt.type}`}>
                      {opt.label}
                    </span>
                  </label>

                  <div className="ml-2 flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleSelectOnly(opt.type)}
                      className="rounded px-1.5 py-0.5 text-[10px] font-medium text-pink-300 hover:bg-pink-950/70 hover:text-pink-200 cursor-pointer"
                      title={`Show only ${opt.label}`}
                    >
                      Only
                    </button>
                    <span className="min-w-[2ch] text-right font-mono text-[11px] text-slate-400 tabular-nums">
                      {opt.count}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          <p className="mt-2 border-t border-slate-800 pt-2 text-[10px] text-slate-400">
            Filters OSM overlays independently of base DO-272 map layers.
          </p>
        </div>
      )}
    </div>
  );
};
