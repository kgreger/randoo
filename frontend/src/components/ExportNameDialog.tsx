import { useState } from "react";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

interface Props {
  // The course name the file carries, which the rider can change.
  defaultName: string;
  onExport: (name: string) => void;
  onClose: () => void;
}

// Asks what the exported file, and with it the course on the device, is called.
export function ExportNameDialog({ defaultName, onExport, onClose }: Props) {
  const { t } = useTranslation();
  const [name, setName] = useState(defaultName);
  const trimmed = name.trim();

  return (
    <div className="map-empty">
      <div className="map-empty-card signin-card">
        <button className="dialog-close" onClick={onClose} aria-label={t("account.close")}>
          <X size={16} strokeWidth={2} aria-hidden="true" />
        </button>

        <div className="account-field-group">
          <label className="account-field-label" htmlFor="export-name">
            {t("exportName.label")}
          </label>
          <input
            id="export-name"
            className="field-input"
            type="text"
            value={name}
            maxLength={120}
            onChange={(e) => setName(e.target.value)}
            onFocus={(e) => e.target.select()}
            onKeyDown={(e) => e.key === "Enter" && trimmed && onExport(trimmed)}
            autoFocus
          />
          <p className="account-hint">{t("exportName.hint")}</p>
          <button className="btn btn-primary" onClick={() => onExport(trimmed)} disabled={!trimmed}>
            {t("exportName.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
