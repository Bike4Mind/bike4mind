import React, { FC, useEffect, useState } from 'react';
import mammoth from 'mammoth';
import { Typography } from '@mui/joy';
import styles from '@/styles/content.module.css';
import { fetchStoredFile } from '@client/app/utils/fetchStoredFile';
import { sanitizeHtmlStrict } from '@client/app/utils/htmlSanitizer';

type DocxViewerProps = {
  fileUrl: string;
};

const DocxViewer: FC<DocxViewerProps> = ({ fileUrl }) => {
  const [htmlContent, setHtmlContent] = useState<string>('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    fetchStoredFile(fileUrl, controller.signal)
      .then(arrayBuffer => {
        return mammoth.convertToHtml({ arrayBuffer });
      })
      .then(result => {
        if (controller.signal.aborted) return;
        // mammoth emits HTML from an untrusted .docx into a plain app-origin DOM sink (no
        // sandbox iframe). Use the strict policy so injected <style>/<link>/document-shell
        // tags cannot smuggle app-origin CSS or external resource loads; inline style="..."
        // attributes (which mammoth uses for layout) survive.
        setHtmlContent(sanitizeHtmlStrict(result.value));
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        console.error('Error fetching and converting DOCX to HTML', error);
        setFailed(true);
      });
    return () => controller.abort();
  }, [fileUrl]);

  if (failed) {
    return (
      <Typography color="danger" data-testid="docx-viewer-error">
        Failed to load document
      </Typography>
    );
  }

  return (
    <div className={`docx-viewer-container ${styles.docxContainer}`}>
      <div className="docx-viewer-content" dangerouslySetInnerHTML={{ __html: htmlContent }} />
    </div>
  );
};

export default DocxViewer;
