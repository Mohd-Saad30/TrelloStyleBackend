import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const ENV_PATH = fileURLToPath(new URL("../../.env", import.meta.url));
const MAX_LISTS = 40;
const MAX_CARDS = 250;

function clipText(val, maxLen) {
  if (typeof val !== "string") return "";
  return val.trim().slice(0, maxLen);
}

function getDueCategory(dueDate, completed) {
  if (!dueDate) return "none";
  if (completed) return "complete";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dueDate);
  if (!match) return "none";
  const due = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffDays = Math.round((due.getTime() - today.getTime()) / 86400000);
  if (diffDays < 0) return "overdue";
  if (diffDays <= 1) return "dueSoon";
  return "upcoming";
}

export function sanitizeBoardPayload(input) {
  if (!input || typeof input !== "object") {
    throw new Error("Invalid request body.");
  }

  const boardTitle = clipText(input.boardTitle, 120) || "Untitled Board";
  const rawLists = Array.isArray(input.lists) ? input.lists.slice(0, MAX_LISTS) : [];

  let cardBudget = MAX_CARDS;
  const lists = [];
  const metrics = {
    totalLists: 0,
    totalCards: 0,
    completedCards: 0,
    activeCards: 0,
    overdueCards: 0,
    dueSoonCards: 0,
    blockedCards: 0,
    highPriorityCards: 0,
  };

  for (const rawList of rawLists) {
    if (!rawList || typeof rawList !== "object") continue;
    const listTitle = clipText(rawList.title, 80) || "Untitled List";
    const rawCards = Array.isArray(rawList.cards) ? rawList.cards : [];
    const cards = [];

    for (const rawCard of rawCards) {
      if (cardBudget <= 0) break;
      if (!rawCard || typeof rawCard !== "object") continue;
      cardBudget--;

      const completed = Boolean(rawCard.completed);
      const dueDate = clipText(rawCard.dueDate, 16);
      const dueState = getDueCategory(dueDate, completed);
      const status = clipText(rawCard.status, 24) || "none";
      const priority = clipText(rawCard.priority, 16) || "none";

      metrics.totalCards++;
      if (completed) metrics.completedCards++;
      else metrics.activeCards++;
      if (dueState === "overdue") metrics.overdueCards++;
      if (dueState === "dueSoon") metrics.dueSoonCards++;
      if (status === "blocked" && !completed) metrics.blockedCards++;
      if (priority === "high" && !completed) metrics.highPriorityCards++;

      const checklistTotal = Number(rawCard.checklistTotal) || 0;
      const checklistDone = Number(rawCard.checklistDone) || 0;

      cards.push({
        title: clipText(rawCard.title, 160) || "Untitled Card",
        description: clipText(rawCard.description, 220),
        completed,
        dueDate,
        dueState,
        status,
        priority,
        labels: Array.isArray(rawCard.labels)
          ? rawCard.labels.slice(0, 6).map((l) => clipText(String(l), 32)).filter(Boolean)
          : [],
        checklist: checklistTotal > 0 ? `${checklistDone}/${checklistTotal}` : "",
      });
    }

    lists.push({ title: listTitle, cards });
  }

  metrics.totalLists = lists.length;
  return { boardTitle, lists, metrics };
}

function buildPrompt(digest) {
  return [
    "Analyze this project board snapshot and produce a concise, practical summary for the project owner.",
    "Return ONLY valid JSON with this exact shape:",
    '{',
    '  "overview": "2-3 sentence summary of overall progress and workload",',
    '  "highlights": ["2-4 concise bullets about completed work or cards progressing well"],',
    '  "attention": ["2-4 concise bullets about overdue, due-soon, blocked, or high-priority cards"],',
    '  "nextSteps": ["2-4 concrete recommended next actions referencing specific card titles"]',
    '}',
    "",
    "Rules:",
    "- Be direct and factual. Reference actual list and card names from the data.",
    "- Do not invent cards, metrics, dates, or assignees not present in the snapshot.",
    "- If there are no risks or overdue items, say so plainly in one bullet.",
    "",
    `Board snapshot JSON:\n${JSON.stringify(digest)}`,
  ].join("\n");
}

function parseAiJson(rawText) {
  if (typeof rawText !== "string") {
    throw new Error("Empty model response.");
  }
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const parsed = JSON.parse(cleaned);
  const normalizeList = (arr) =>
    Array.isArray(arr)
      ? arr.map((item) => clipText(String(item), 240)).filter(Boolean).slice(0, 5)
      : [];

  return {
    overview: clipText(parsed.overview, 600) || "Board summary generated.",
    highlights: normalizeList(parsed.highlights),
    attention: normalizeList(parsed.attention),
    nextSteps: normalizeList(parsed.nextSteps),
  };
}

async function callGemini({ digest, apiKey, model }) {
  const cleanModel = model.replace(/^models\//i, "");
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    cleanModel,
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: buildPrompt(digest) }] }],
      generationConfig: {
        temperature: 0.25,
        maxOutputTokens: 2048,
        responseMimeType: "application/json",
      },
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`Gemini API error (${res.status}): ${errBody.slice(0, 300)}`);
  }

  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const text = parts
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
  return parseAiJson(text);
}

async function callOpenAI({ digest, apiKey, model, baseUrl }) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      model,
      temperature: 0.25,
      max_tokens: 700,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "You summarize Kanban project boards concisely and return strict JSON only.",
        },
        { role: "user", content: buildPrompt(digest) },
      ],
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(`OpenAI API error (${res.status}): ${errBody.slice(0, 200)}`);
  }

  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content;
  return parseAiJson(text);
}

function buildLocalFallbackSummary(digest) {
  const { boardTitle, lists, metrics } = digest;
  const allCards = lists.flatMap((list) =>
    list.cards.map((card) => ({ ...card, listTitle: list.title })),
  );

  if (metrics.totalCards === 0) {
    return {
      overview: `"${boardTitle}" currently has ${metrics.totalLists} list(s) and no cards yet.`,
      highlights: ["Board structure is ready for new tasks."],
      attention: ["No blockers or overdue deadlines."],
      nextSteps: ["Add your first cards to start tracking progress."],
    };
  }

  const completionPct = Math.round((metrics.completedCards / metrics.totalCards) * 100);
  const busiestList = [...lists].sort((a, b) => b.cards.length - a.cards.length)[0];

  const overview = `"${boardTitle}" tracks ${metrics.totalCards} card(s) across ${metrics.totalLists} list(s), with ${metrics.completedCards} completed (${completionPct}%) and ${metrics.activeCards} active. ${
    busiestList ? `"${busiestList.title}" holds the largest share with ${busiestList.cards.length} card(s).` : ""
  }`.trim();

  const highlights = [];
  const completed = allCards.filter((c) => c.completed);
  const inReview = allCards.filter((c) => !c.completed && c.status === "in_review");
  if (completed.length > 0) {
    highlights.push(
      `${completed.length} completed card(s), including "${completed[0].title}".`,
    );
  }
  if (inReview.length > 0) {
    highlights.push(
      `${inReview.length} card(s) in review: ${inReview
        .slice(0, 2)
        .map((c) => `"${c.title}"`)
        .join(", ")}.`,
    );
  }
  const activeProgress = allCards.filter((c) => !c.completed && c.status === "in_progress");
  if (activeProgress.length > 0) {
    highlights.push(
      `${activeProgress.length} card(s) actively in progress (${activeProgress
        .slice(0, 2)
        .map((c) => `"${c.title}"`)
        .join(", ")}).`,
    );
  }
  if (highlights.length === 0) {
    highlights.push(`${metrics.activeCards} active card(s) organized across ${metrics.totalLists} list(s).`);
  }

  const attention = [];
  const overdue = allCards.filter((c) => c.dueState === "overdue");
  const dueSoon = allCards.filter((c) => c.dueState === "dueSoon");
  const blocked = allCards.filter((c) => !c.completed && c.status === "blocked");
  const highPri = allCards.filter((c) => !c.completed && c.priority === "high");

  if (overdue.length > 0) {
    attention.push(
      `${overdue.length} overdue card(s): ${overdue
        .slice(0, 2)
        .map((c) => `"${c.title}" (${c.dueDate})`)
        .join(", ")}.`,
    );
  }
  if (blocked.length > 0) {
    attention.push(
      `${blocked.length} blocked card(s): ${blocked
        .slice(0, 2)
        .map((c) => `"${c.title}"`)
        .join(", ")}.`,
    );
  }
  if (dueSoon.length > 0) {
    attention.push(
      `${dueSoon.length} card(s) due within 24 hours: ${dueSoon
        .slice(0, 2)
        .map((c) => `"${c.title}"`)
        .join(", ")}.`,
    );
  }
  if (highPri.length > 0) {
    attention.push(
      `${highPri.length} high-priority open card(s) including "${highPri[0].title}".`,
    );
  }
  if (attention.length === 0) {
    attention.push("No overdue or blocked cards right now.");
  }

  const nextSteps = [];
  if (blocked[0]) nextSteps.push(`Unblock "${blocked[0].title}" in "${blocked[0].listTitle}".`);
  if (overdue[0]) nextSteps.push(`Complete or reschedule overdue card "${overdue[0].title}".`);
  if (dueSoon[0]) nextSteps.push(`Finish "${dueSoon[0].title}" before its ${dueSoon[0].dueDate} deadline.`);
  if (inReview[0]) nextSteps.push(`Wrap up review on "${inReview[0].title}".`);
  if (nextSteps.length === 0) {
    const firstActive = allCards.find((c) => !c.completed);
    if (firstActive) {
      nextSteps.push(`Pick up "${firstActive.title}" from "${firstActive.listTitle}".`);
    }
  }

  return { overview, highlights, attention, nextSteps };
}

export async function generateBoardSummary(rawPayload) {
  const digest = sanitizeBoardPayload(rawPayload);

  // If server was started before Server/.env was edited, pick up newly saved keys without requiring restart
  if (!process.env.GEMINI_API_KEY?.trim() && !process.env.OPENAI_API_KEY?.trim()) {
    dotenv.config({ path: ENV_PATH, override: true });
  }

  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const openaiKey = process.env.OPENAI_API_KEY?.trim();

  if (geminiKey) {
    const model = process.env.GEMINI_MODEL?.trim() || "gemini-3.8-flash";
    const summary = await callGemini({ digest, apiKey: geminiKey, model });
    return {
      provider: "gemini",
      model,
      notice: "",
      generatedAt: new Date().toISOString(),
      metrics: digest.metrics,
      summary,
    };
  }

  if (openaiKey) {
    const model = process.env.OPENAI_MODEL?.trim() || "gpt-4o-mini";
    const baseUrl = process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1";
    const summary = await callOpenAI({ digest, apiKey: openaiKey, model, baseUrl });
    return {
      provider: "openai",
      model,
      notice: "",
      generatedAt: new Date().toISOString(),
      metrics: digest.metrics,
      summary,
    };
  }

  return {
    provider: "local",
    model: "deterministic",
    notice:
      "No GEMINI_API_KEY or OPENAI_API_KEY set in Server/.env — showing local server analysis.",
    generatedAt: new Date().toISOString(),
    metrics: digest.metrics,
    summary: buildLocalFallbackSummary(digest),
  };
}
