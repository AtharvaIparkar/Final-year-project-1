import { useCallback, useRef, useState, type ChangeEvent } from "react";
import { FileUp } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ApiError } from "@/lib/api-client";
import { useUploadJudgmentMutation } from "@/features/judgments/judgments.api";
import {
  formatFileSize,
  MAX_UPLOAD_MB_DEFAULT,
  validatePdfFileSelection,
} from "@/features/judgments/judgments.schemas";

export interface UploadJudgmentPanelProps {
  onUploaded?: (judgmentId: string) => void;
}

export function UploadJudgmentPanel({ onUploaded }: UploadJudgmentPanelProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const uploadMutation = useUploadJudgmentMutation();

  const handleFileChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setUploadError(null);
    const file = event.target.files?.[0] ?? null;
    if (!file) {
      setSelectedFile(null);
      setValidationError(null);
      return;
    }

    const clientError = validatePdfFileSelection(file, MAX_UPLOAD_MB_DEFAULT);
    if (clientError) {
      setSelectedFile(null);
      setValidationError(clientError);
      return;
    }

    setValidationError(null);
    setSelectedFile(file);
  }, []);

  const handleUpload = useCallback(async () => {
    if (!selectedFile) {
      setValidationError("Select a valid court judgment PDF before uploading.");
      return;
    }

    setUploadError(null);
    try {
      const result = await uploadMutation.mutateAsync(selectedFile);
      toast.success("Judgment uploaded and queued for ingestion.");
      setSelectedFile(null);
      if (inputRef.current) {
        inputRef.current.value = "";
      }
      onUploaded?.(result.judgment.id);
    } catch (error) {
      setUploadError(
        error instanceof ApiError
          ? error.message
          : "Failed to upload judgment PDF. Please try again.",
      );
    }
  }, [onUploaded, selectedFile, uploadMutation]);

  const activeError = validationError ?? uploadError;

  return (
    <Card className="bg-surface">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FileUp className="h-4 w-4 text-accent" aria-hidden="true" />
          <span>Upload Court Judgment PDF</span>
        </CardTitle>
        <CardDescription>
          Private corpus upload (.pdf, up to {MAX_UPLOAD_MB_DEFAULT} MB and 500 pages). Scanned
          pages run configurable OCR automatically.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <label htmlFor="judgment-pdf-upload" className="sr-only">
            Select court judgment PDF file
          </label>
          <input
            ref={inputRef}
            id="judgment-pdf-upload"
            type="file"
            accept=".pdf,application/pdf"
            onChange={handleFileChange}
            disabled={uploadMutation.isPending}
            className="block w-full text-sm text-ink-secondary file:mr-3 file:rounded-md file:border file:border-border file:bg-canvas file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-ink hover:file:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
          />
          <Button
            onClick={handleUpload}
            disabled={uploadMutation.isPending || !selectedFile || Boolean(validationError)}
            className="shrink-0"
          >
            {uploadMutation.isPending ? "Uploading..." : "Upload PDF"}
          </Button>
        </div>

        {selectedFile ? (
          <p className="text-xs text-ink-secondary">
            Selected: <span className="font-medium text-ink">{selectedFile.name}</span> (
            {formatFileSize(selectedFile.size)})
          </p>
        ) : null}

        {activeError ? (
          <div
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive"
          >
            {activeError}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
