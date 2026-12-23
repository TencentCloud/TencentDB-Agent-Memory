import { useTranslation } from 'react-i18next';
import { Button, Modal } from 'tea-component';
import type { WikiSourceImportResult } from '@/lib/api/knowledge-api';

export function WikiImportResultDialog({
  result,
  onClose,
}: {
  result: WikiSourceImportResult;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Modal visible caption={t('wiki.importResult.title')} onClose={onClose}>
      <Modal.Body>
        <p>
          {t('wiki.importResult.summary', {
            imported: result.imported,
            failed: result.failed.length,
            skipped: result.skippedDirs,
          })}
        </p>
        {result.failed.length > 0 && (
          <ul style={{ maxHeight: '40vh', overflow: 'auto', overflowWrap: 'anywhere' }}>
            {result.failed.map(({ id, error }, index) => (
              <li key={`${id}-${index}`}><strong>{id}</strong> · {error}</li>
            ))}
          </ul>
        )}
        {result.warnings.length > 0 && (
          <ul style={{ maxHeight: '20vh', overflow: 'auto', overflowWrap: 'anywhere' }}>
            {result.warnings.map((warning, index) => (
              <li key={`${warning}-${index}`}>{warning}</li>
            ))}
          </ul>
        )}
      </Modal.Body>
      <Modal.Footer>
        <Button type="primary" onClick={onClose}>{t('common.close')}</Button>
      </Modal.Footer>
    </Modal>
  );
}
