import DrawingLineStyleControls, { type DrawingLineAppearance } from "./DrawingLineStyleControls";
import type { DrawingAuxiliaryLineId, DrawingAuxiliaryLines, DrawingExtension } from "./drawingGeometry";

type AuxiliaryLineControl = {
  id: DrawingAuxiliaryLineId;
  label: string;
  parent?: DrawingAuxiliaryLineId;
  defaultPattern?: DrawingLineAppearance["pattern"];
};

const auxiliaryGroups: readonly { label?: string; lines: readonly AuxiliaryLineControl[] }[] = [
  { lines: [{ id: "center", label: "本区间中线", defaultPattern: "dash" }] },
  {
    label: "上方扩展",
    lines: [
      { id: "upperEdge", label: "上方扩展边" },
      { id: "upperCenter", label: "上方扩展中线", defaultPattern: "dash", parent: "upperEdge" },
    ],
  },
  {
    label: "下方扩展",
    lines: [
      { id: "lowerEdge", label: "下方扩展边" },
      { id: "lowerCenter", label: "下方扩展中线", defaultPattern: "dash", parent: "lowerEdge" },
    ],
  },
];

export default function DrawingAuxiliaryControls({
  appearance, extension, auxiliaryLines, portalHost, disabled, onChange,
}: {
  appearance: DrawingLineAppearance;
  extension: DrawingExtension;
  auxiliaryLines?: DrawingAuxiliaryLines;
  portalHost?: HTMLElement;
  disabled: boolean;
  onChange: (lines: DrawingAuxiliaryLines) => void;
}) {
  return (
    <div className="drawing-edit-auxiliary">
      {auxiliaryGroups.map(({ label, lines }) => (
        <div className="drawing-edit-auxiliary-group" key={lines[0].id} role={label ? "group" : undefined} aria-label={label}>
          {label && <h3>{label}</h3>}
          {lines.map((line) => {
            const setting = auxiliaryLines?.[line.id] ?? {
              enabled: false,
              appearance: { ...appearance, pattern: line.defaultPattern ?? appearance.pattern },
            };
            const parentOff = line.parent !== undefined && !auxiliaryLines?.[line.parent]?.enabled;
            const rowDisabled = disabled || parentOff;
            const updateSetting = (patch: Partial<typeof setting>) => {
              onChange({ ...auxiliaryLines, [line.id]: { ...setting, ...patch } });
            };
            return (
              <div key={line.id} className={`drawing-edit-auxiliary-row${line.parent ? " is-child" : ""}${parentOff ? " is-unavailable" : ""}`}>
                <label className="drawing-edit-auxiliary-toggle">
                  <input
                    type="checkbox"
                    checked={setting.enabled}
                    disabled={rowDisabled}
                    onChange={(event) => updateSetting({ enabled: event.currentTarget.checked })}
                  />
                  {line.label}
                </label>
                <DrawingLineStyleControls
                  ariaLabel={`${line.label}样式`}
                  appearance={setting.appearance}
                  extension={extension}
                  portalHost={portalHost}
                  showLabel={false}
                  showExtension={false}
                  disabled={rowDisabled}
                  onChange={(_, nextAppearance) => updateSetting({ appearance: nextAppearance })}
                />
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}
