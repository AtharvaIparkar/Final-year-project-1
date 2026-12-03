import type { AppPrismaClient } from "../../lib/prisma.js";

export async function getUserDashboardSummary(prisma: AppPrismaClient, userId: string) {
  const [
    statusCountsRaw,
    workspaceCount,
    chatSessionCount,
    reportCount,
    summaryCount,
    recentJudgments,
    recentChats,
    recentReports,
  ] = await Promise.all([
    prisma.judgment.groupBy({
      by: ["status"],
      where: { userId },
      _count: { _all: true },
    }),
    prisma.workspace.count({ where: { userId } }),
    prisma.chatSession.count({ where: { userId } }),
    prisma.researchReport.count({ where: { userId } }),
    prisma.judgmentSummary.count({ where: { userId } }),
    prisma.judgment.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: {
        id: true,
        originalFilename: true,
        caseTitle: true,
        courtName: true,
        neutralCitation: true,
        status: true,
        pageCount: true,
        createdAt: true,
      },
    }),
    prisma.chatSession.findMany({
      where: { userId },
      orderBy: { updatedAt: "desc" },
      take: 5,
      select: {
        id: true,
        title: true,
        workspaceId: true,
        updatedAt: true,
        _count: { select: { messages: true } },
      },
    }),
    prisma.researchReport.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: {
        id: true,
        title: true,
        format: true,
        byteSize: true,
        createdAt: true,
      },
    }),
  ]);

  let totalJudgments = 0;
  let completedJudgments = 0;
  let processingJudgments = 0;
  let failedJudgments = 0;

  for (const row of statusCountsRaw) {
    const count = row._count._all;
    totalJudgments += count;
    if (row.status === "COMPLETED") {
      completedJudgments += count;
    } else if (row.status === "FAILED") {
      failedJudgments += count;
    } else {
      processingJudgments += count;
    }
  }

  return {
    metrics: {
      totalJudgments,
      completedJudgments,
      processingJudgments,
      failedJudgments,
      workspaces: workspaceCount,
      chatSessions: chatSessionCount,
      summariesGenerated: summaryCount,
      reportsExported: reportCount,
    },
    recentJudgments: recentJudgments.map((j) => ({
      id: j.id,
      title: j.caseTitle ?? j.originalFilename,
      courtName: j.courtName,
      neutralCitation: j.neutralCitation,
      status: j.status,
      pageCount: j.pageCount,
      createdAt: j.createdAt.toISOString(),
    })),
    recentChats: recentChats.map((c) => ({
      id: c.id,
      title: c.title,
      workspaceId: c.workspaceId,
      messageCount: c._count.messages,
      updatedAt: c.updatedAt.toISOString(),
    })),
    recentReports: recentReports.map((r) => ({
      id: r.id,
      title: r.title,
      format: r.format,
      byteSize: r.byteSize,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}
