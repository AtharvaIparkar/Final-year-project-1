import { useEffect, useMemo, useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api-client";
import { useUpdateJudgmentMetadataMutation } from "@/features/judgments/judgments.api";
import {
  type JudgmentDto,
  type JudgmentMetadataFormValues,
  judgmentMetadataFormSchema,
} from "@/features/judgments/judgments.schemas";

export interface JudgmentMetadataFormProps {
  judgment: JudgmentDto;
}

function toDefaultFormValues(judgment: JudgmentDto): JudgmentMetadataFormValues {
  return {
    caseTitle: judgment.caseTitle ?? "",
    courtName: judgment.courtName ?? "",
    caseNumber: judgment.caseNumber ?? "",
    judgmentDate: judgment.judgmentDate ?? "",
    neutralCitation: judgment.neutralCitation ?? "",
    petitioner: judgment.parties?.petitioner ?? "",
    respondent: judgment.parties?.respondent ?? "",
    judgesText: Array.isArray(judgment.judges) ? judgment.judges.join(", ") : "",
    statutesText: Array.isArray(judgment.statutes) ? judgment.statutes.join(", ") : "",
  };
}

export function JudgmentMetadataForm({ judgment }: JudgmentMetadataFormProps) {
  const [submitError, setSubmitError] = useState<string | null>(null);
  const updateMutation = useUpdateJudgmentMetadataMutation(judgment.id);
  const defaultValues = useMemo(() => toDefaultFormValues(judgment), [judgment]);

  const form = useForm<JudgmentMetadataFormValues>({
    resolver: zodResolver(judgmentMetadataFormSchema),
    defaultValues,
  });

  useEffect(() => {
    form.reset(defaultValues);
  }, [defaultValues, form]);

  const handleSubmit = async (values: JudgmentMetadataFormValues) => {
    setSubmitError(null);
    try {
      await updateMutation.mutateAsync(values);
      toast.success("Judgment metadata saved.");
    } catch (error) {
      setSubmitError(
        error instanceof ApiError ? error.message : "Failed to save judgment metadata.",
      );
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Legal Metadata</CardTitle>
        <CardDescription>
          Extracted Indian court details. Blank fields indicate absence or low confidence; saved
          corrections persist with manual provenance across retries.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={form.handleSubmit(handleSubmit)} className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-1.5 md:col-span-2">
              <Label htmlFor="meta-case-title">Case Title</Label>
              <Input id="meta-case-title" {...form.register("caseTitle")} />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="meta-court-name">Court</Label>
              <Input id="meta-court-name" {...form.register("courtName")} />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="meta-case-number">Case Number</Label>
              <Input id="meta-case-number" {...form.register("caseNumber")} />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="meta-neutral-citation">Neutral Citation</Label>
              <Input
                id="meta-neutral-citation"
                placeholder="e.g. 2024 INSC 101"
                {...form.register("neutralCitation")}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="meta-judgment-date">Judgment Date</Label>
              <Input
                id="meta-judgment-date"
                placeholder="YYYY-MM-DD"
                {...form.register("judgmentDate")}
              />
              {form.formState.errors.judgmentDate ? (
                <p role="alert" className="text-xs text-destructive">
                  {form.formState.errors.judgmentDate.message}
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="meta-petitioner">Petitioner / Appellant</Label>
              <Input id="meta-petitioner" {...form.register("petitioner")} />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="meta-respondent">Respondent</Label>
              <Input id="meta-respondent" {...form.register("respondent")} />
            </div>

            <div className="space-y-1.5 md:col-span-2">
              <Label htmlFor="meta-judges">Bench / Judges (comma-separated)</Label>
              <Input id="meta-judges" {...form.register("judgesText")} />
            </div>

            <div className="space-y-1.5 md:col-span-2">
              <Label htmlFor="meta-statutes">Statutes &amp; Provisions (comma-separated)</Label>
              <Input id="meta-statutes" {...form.register("statutesText")} />
            </div>
          </div>

          {submitError ? (
            <div
              role="alert"
              className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-destructive"
            >
              {submitError}
            </div>
          ) : null}

          <div className="flex justify-end">
            <Button type="submit" disabled={updateMutation.isPending}>
              {updateMutation.isPending ? "Saving..." : "Save metadata"}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
