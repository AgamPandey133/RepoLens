# RepoLens — Complete Technical Interview Guide (Q&A)

This document contains a comprehensive collection of technical interview questions and detailed answers based on the architecture, engineering decisions, and implementation of **RepoLens**. It covers **System Design, Hybrid RAG, Agentic AI, Next.js 15 internals, PostgreSQL + pgvector, Observability, and Production Troubleshooting**.

---

## Table of Contents
1. [Project Overview & Elevator Pitch](#1-project-overview--elevator-pitch)
2. [High-Level System Architecture](#2-high-level-system-architecture)
3. [Retrieval-Augmented Generation (RAG) Deep Dive](#3-retrieval-augmented-generation-rag-deep-dive)
4. [Autonomous Agentic Workflows (PR Review Agent)](#4-autonomous-agentic-workflows-pr-review-agent)
5. [Database Design, pgvector & Multi-Tenancy](#5-database-design-pgvector--multi-tenancy)
6. [Next.js 15 & Frontend Engineering](#6-nextjs-15--frontend-engineering)
7. [Authentication, Security & Performance](#7-authentication-security--performance)
8. [Meeting Processing & Media Pipeline](#8-meeting-processing--media-pipeline)
9. [Production Debugging, Trade-Offs & Edge Cases](#9-production-debugging-trade-offs--edge-cases)
10. [Quick-Fire Behavioral & Architectural Questions](#10-quick-fire-behavioral--architectural-questions)

---

## 1. Project Overview & Elevator Pitch

### Q1: Can you describe RepoLens in 60 seconds?
> **Answer:**  
> **RepoLens** is an AI-powered codebase intelligence and developer onboarding platform. It bridges the gap between static repositories and developer comprehension by combining:
> 1. **Codebase RAG (Retrieval-Augmented Generation):** Ingests entire GitHub repositories, generates semantic embeddings via Google's `text-embedding-004`, and stores them in Supabase PostgreSQL using `pgvector` for conversational code exploration with streamed responses.
> 2. **3-Stage Hybrid Retrieval Pipeline:** Combines vector similarity (cosine distance), BM25-inspired keyword frequency re-ranking, and an LLM cross-encoder stage using Gemini 2.0 Flash to achieve high retrieval precision.
> 3. **Autonomous Agentic PR Reviewer:** An automated multi-step agent (`Plan → Retrieve → Review → Reflect`) that inspects pull request diffs, gathers context using hybrid search, and outputs structured code reviews with hallucination self-reflection.
> 4. **Meeting Issue Extractor:** Transcribes standup and architectural recordings using AssemblyAI with speaker diarization and extracts actionable developer issues.
> 5. **Modern Full-Stack Stack:** Built with Next.js 15 App Router, React 19, TypeScript, Prisma ORM, Tailwind CSS v4, and TanStack React Query.

### Q2: What core problem does RepoLens solve that standard tools (like GitHub search) fail at?
> **Answer:**  
> Standard keyword search (grep, GitHub search) requires knowing exact function or variable names. It fails on semantic queries like *"Where do we authenticate webhook payloads?"* or *"How does session token revocation work?"*.  
> Furthermore, naive LLM integrations fail because code repositories exceed LLM context windows or cause hallucinations when given raw code dumps. RepoLens solves this through **hierarchical code summarization, semantic vector indexing, hybrid BM25 + vector re-ranking, and post-generation faithfulness evaluation (RAGAS-style grounding)**.

---

## 2. High-Level System Architecture

```mermaid
flowchart TD
    User["Developer / User Client"] -->|HTTPS / Next.js 15| App["RepoLens App Router"]
    
    subgraph Frontend & Middleware
        App --> Mid["Middleware (Route Guard & Cookie Auth)"]
        App --> Actions["Server Actions / API Routes"]
        App --> UI["Tailwind v4 + Shadcn UI"]
    end
    
    subgraph Data & Storage
        Actions --> Prisma["Prisma ORM"]
        Prisma --> DB[("Supabase PostgreSQL + pgvector")]
        Actions --> Storage["Supabase Storage (Audio Uploads)"]
    end

    subgraph External AI & Services
        Actions --> Octokit["GitHub Octokit API (Commits & PRs)"]
        Actions --> LangChain["LangChain GitHubLoader"]
        Actions --> Gemini["Google Gemini 2.0 Flash & Embeddings"]
        Actions --> Assembly["AssemblyAI (Speech-to-Text)"]
    end
```

### Q3: Walk me through the end-to-end lifecycle of onboarding a new GitHub repository into RepoLens.
> **Answer:**
> 1. **Repository Ingestion:** The user submits a GitHub repository URL. The backend invokes LangChain's `GithubRepoLoader` using a Personal Access Token (`GITHUB_ACCESS_TOKEN`), recursively traversing the repository tree while excluding locks and minified assets (`package-lock.json`, `bun.lockb`, etc.).
> 2. **Chunking & Hierarchical Summarization:** For each file (clamped up to 10,000 characters), Gemini generates a concise 100-word engineering summary explaining the architectural purpose of the file.
> 3. **Vector Embedding:** The summary is vectorized using Google's `text-embedding-004` model into a 768-dimensional float vector.
> 4. **Storage in PostgreSQL:** The file path, raw source code, summary, and vector embedding are written into the `SourceCodeEmbedding` table with the foreign key `projectId`.
> 5. **Commit History Ingestion:** Simultaneously, Octokit fetches the latest 10 commits, generates AI commit summaries using Gemini diff parsing, and persists them into the `Commit` table.
> 6. **Availability:** Once completed, the repository is immediately ready for hybrid semantic Q&A and automated PR reviews.

---

## 3. Retrieval-Augmented Generation (RAG) Deep Dive

### Q4: Explain the 3-stage Hybrid RAG pipeline implemented in RepoLens. Why not just use raw vector search?
> **Answer:**  
> Raw dense vector search alone suffers from two critical flaws in code search:
> 1. **Loss of Lexical Specificity:** Embeddings capture general semantic meaning but struggle with exact identifiers (e.g. `useSignIn`, `LLMCallLog`, `auth.ts`).
> 2. **False Positives:** High cosine similarity can occur between functionally unrelated files simply because they share boilerplate comments or import structures.
>
> To resolve this, RepoLens implements a **3-Stage Hybrid Retrieval Pipeline** (`rag-pipeline.ts`):
>
> 1. **Stage 1 — Vector Search (Candidate Recall):**  
>    Queries PostgreSQL using the cosine distance operator `<=>`:
>    ```sql
>    SELECT "fileName", "sourceCode", "summary",
>           1 - ("summaryEmbedding" <=> ${vectorQuery}::vector) AS "similarity"
>    FROM "SourceCodeEmbedding"
>    WHERE 1 - ("summaryEmbedding" <=> ${vectorQuery}::vector) > 0.4
>      AND "projectId" = ${projectId}
>    ORDER BY "similarity" DESC
>    LIMIT 20;
>    ```
>    This retrieves the top 20 candidate chunks with similarity $> 0.4$.
>
> 2. **Stage 2 — BM25-Inspired Lexical Re-ranking:**  
>    A custom in-memory TypeScript implementation of BM25 scoring:
>    $$\text{Score} = \sum_{t \in Q} \frac{\text{TF}(t, D) \cdot (k_1 + 1)}{\text{TF}(t, D) + k_1 \cdot \left(1 - b + b \cdot \frac{|D|}{\text{avgdl}}\right)}$$
>    *(with hyperparameters $k_1 = 1.5, b = 0.75$)*.  
>    Exact keyword matches inside `fileName` receive an extra 1.5x multiplier. BM25 scores are normalized to a scale of 0–10.
>
> 3. **Stage 3 — LLM Cross-Encoder Re-ranking:**  
>    The top normalized candidates are passed to Gemini 2.0 Flash in a single prompt asking it to evaluate relevance on a 0–10 scale.
>
> 4. **Score Fusion:**  
>    The final ranking combines all three signals:
>    $$\text{FinalScore} = (\text{CosineSimilarity} \times 10 \times 0.4) + (\text{BM25Score} \times 0.3) + (\text{LLMScore} \times 0.3)$$
>    The top 5 highest-scoring chunks are injected into the final LLM prompt.

### Q5: What vector distance metric do you use, and what is the difference between `<=>`, `<->`, and `<#>` in pgvector?
> **Answer:**  
> In `pgvector`:
> - `<=>` represents **Cosine Distance**: $1 - \cos(\theta)$. Cosine distance measures the angle between vectors regardless of magnitude, making it ideal for text embeddings.
> - `<->` represents **Euclidean (L2) Distance**: $\sqrt{\sum (u_i - v_i)^2}$.
> - `<#>` represents **Negative Inner Product (Dot Product)**: $-\sum (u_i \cdot v_i)$.
> 
> RepoLens uses `<=>` (Cosine Distance) because Google `text-embedding-004` produces directional representations where document similarity is proportional to the angular cosine metric. The similarity score is computed as:
> $$\text{similarity} = 1 - (\text{summaryEmbedding} \Leftrightarrow \text{queryVector})$$

### Q6: How do you evaluate and prevent hallucinations in RepoLens?
> **Answer:**  
> RepoLens implements two layers of hallucination defense:
> 1. **Prompt Constraint:** The system prompt explicitly instructs the LLM:
>    ```text
>    - Answer using ONLY the information provided in the context below
>    - If the context does not contain enough information, say so clearly
>    ```
> 2. **RAGAS-Inspired Faithfulness Scoring:** After the answer is generated, an asynchronous evaluation function (`scoreAnswerFaithfulness`) sends the `(question, context, answer)` triplet to Gemini:
>    - **100:** Every claim is explicitly supported by the retrieved context.
>    - **70–99:** Most claims supported, minor extrapolations.
>    - **40–69:** Notable gaps or unsupported statements.
>    - **0–39:** Significant hallucinated claims.
>    The evaluation score is recorded in the `RAGEvaluation` database table along with `chunksRetrieved`, `topSimilarity`, and `ragLatencyMs` for observability.

### Q7: How is the streaming response implemented for Code Q&A?
> **Answer:**  
> RepoLens uses the Vercel AI SDK (`ai` and `@ai-sdk/google`) within a Next.js Server Action (`askQuestion` in `action.ts`):
> ```typescript
> const { textStream } = await streamText({
>     model: google("gemini-2.0-flash"),
>     prompt: constructPrompt(context, question),
> });
> ```
> The client consumes the stream in chunks using an asynchronous generator (`for await (const delta of textStream)`), allowing the UI to render answers progressively with syntax highlighting without waiting for the full completion.

---

## 4. Autonomous Agentic Workflows (PR Review Agent)

### Q8: How does the Autonomous PR Review Agent work? Walk through its architecture.
> **Answer:**  
> The PR Review Agent (`pr-review-agent.ts`) follows the **Plan $\rightarrow$ Retrieve $\rightarrow$ Review $\rightarrow$ Reflect** autonomous agentic pattern:
> 
> ```
> [GitHub PR URL]
>        │
>        ▼
> ┌──────────────┐
> │ 1. PLAN      │ ──> Parses PR URL, calls GitHub API for files & diff patches
> └──────────────┘
>        │
>        ▼
> ┌──────────────┐
> │ 2. RETRIEVE  │ ──> Vector search + hybrid rerank on existing codebase per file
> └──────────────┘
>        │
>        ▼
> ┌──────────────┐
> │ 3. REVIEW    │ ──> Structured review: bug, improvement, security, praise
> └──────────────┘
>        │
>        ▼
> ┌──────────────┐
> │ 4. REFLECT   │ ──> Verifies suggestions are grounded, flags hallucinations
> └──────────────┘
>        │
>        ▼
> [Structured Review JSON + Overall Score (0-100)]
> ```
>
> 1. **Step 1 — PLAN:** The agent extracts `owner`, `repo`, and `pullNumber`, fetches the modified files list and diff patches via `https://api.github.com/repos/{owner}/{repo}/pulls/{pullNumber}/files`, and limits analysis to the 5 most significant files to prevent token saturation.
> 2. **Step 2 — RETRIEVE:** For each changed file, the agent creates a search query combining the filename and patch (`file.filename + " " + file.patch`), generates an embedding, and queries the database for related existing codebase chunks.
> 3. **Step 3 — REVIEW:** The agent instructs Gemini 2.0 Flash to review the changes across 5 strict categories: `bug`, `improvement`, `security`, `style`, and `praise`, with severity levels (`critical`, `major`, `minor`, `info`) and actionable replacement code suggestions.
> 4. **Step 4 — REFLECT (Self-Verification):** The agent runs a self-reflection pass over its own proposed comments: if a comment references an API, class, or function not present in the diff or retrieved context, it rejects or revises the comment before returning the final report.

### Q9: Why use Gemini 2.0 Flash instead of Gemini 2.0 Pro or GPT-4o for the PR reviewer and RAG?
> **Answer:**  
> 1. **Latency:** Gemini 2.0 Flash offers sub-second time-to-first-token (TTFT), which is vital for interactive Q&A and multi-step agent pipelines where multiple LLM calls occur in sequence.
> 2. **Cost-to-Performance Ratio:** Reranking and reflection require multiple sequential prompts. Gemini 2.0 Flash provides near-frontier reasoning at a fraction of the cost.
> 3. **Structured Output Reliability:** Gemini 2.0 Flash reliably conforms to strict JSON schema instructions without markdown wrapping.

---

## 5. Database Design, pgvector & Multi-Tenancy

### Q10: How is the database schema structured to support multi-tenancy and data isolation?
> **Answer:**  
> Multi-tenancy is enforced at the schema and query levels:
> - **`User` and `Project` Models:** Associated via a many-to-many join model `UserToProject` with composite uniqueness:
>   ```prisma
>   model UserToProject {
>     userId    String
>     projectId String
>     user      User     @relation(fields: [userId], references: [id])
>     project   Project  @relation(fields: [projectId], references: [id], onDelete: Cascade)
>     @@unique([userId, projectId])
>   }
>   ```
> - **Row-Level Project Scoping:** Every sensitive asset (`SourceCodeEmbedding`, `Commit`, `Meeting`, `Question`) has a direct foreign key to `projectId`.
> - **Query Isolation:** Vector search, commit browsing, and Q&A endpoints always filter by `WHERE "projectId" = ${projectId}`. Additionally, API handlers verify `UserToProject` membership before returning data or executing server actions.

### Q11: How is the vector column defined in Prisma given that Prisma doesn't natively support vectors?
> **Answer:**  
> Prisma does not have a native `Vector` scalar type in its standard DSL. To support `pgvector`, RepoLens uses:
> 1. **Schema Preview Features:**
>    ```prisma
>    generator client {
>      provider = "prisma-client-js"
>      previewFeatures = ["postgresqlExtensions"]
>    }
>    datasource db {
>      provider   = "postgresql"
>      url        = env("DATABASE_URL")
>      directUrl  = env("DIRECT_URL")
>      extensions = [vector]
>    }
>    ```
> 2. **`Unsupported` Column Mapping:**
>    ```prisma
>    model SourceCodeEmbedding {
>      id               String                      @id @default(cuid())
>      summaryEmbedding Unsupported("Vector(768)")?
>      sourceCode       String
>      fileName         String
>      summary          String
>      projectId        String
>      project          Project                     @relation(fields: [projectId], references: [id], onDelete: Cascade)
>    }
>    ```
> 3. **Raw SQL Operations:** Vector insertion and nearest-neighbor search are performed using parameterized Prisma raw queries (`prisma.$executeRaw` and `prisma.$queryRaw`), casting vectors explicitly: `${vectorQuery}::vector`.

### Q12: Why do we have both `DATABASE_URL` and `DIRECT_URL` in the environment configuration?
> **Answer:**  
> This is a best practice for Supabase / PostgreSQL deployments:
> - **`DATABASE_URL`:** Points to Supabase's **PgBouncer Connection Pooler** (port 6543, with `?pgbouncer=true`). In serverless and containerized environments like Next.js and Render, requests spawn frequent connections that would rapidly exhaust PostgreSQL's max connection limit. PgBouncer pools and shares transactions efficiently.
> - **`DIRECT_URL`:** Points directly to PostgreSQL (port 5432). Prisma requires a direct, unpooled connection to perform migrations (`prisma migrate`) and schema queries, because PgBouncer in transaction mode does not support prepared statements or advisory locks.

---

## 6. Next.js 15 & Frontend Engineering

### Q13: What breaking changes did Next.js 15 introduce, and how were they handled in this project?
> **Answer:**  
> Next.js 15 made route handler parameters and search parameters **asynchronous**:
> - **Previous (Next.js 14):**
>   ```typescript
>   export async function GET(req: Request, { params }: { params: { id: string } }) {
>     const id = params.id;
>   }
>   ```
> - **Next.js 15 Requirement:**
>   `params` is a `Promise`:
>   ```typescript
>   export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
>     const { id } = await params;
>   }
>   ```
> In RepoLens, all dynamic route handlers (`/api/projects/[id]`, `/api/meetings/[id]`, `/api/projects/[id]/team`, `/api/projects/[id]/commits`, `/api/projects/[id]/join`, `/api/questions/[projectId]`) were migrated to await `params` as promises, eliminating build-time type errors and runtime warnings.

### Q14: How did you fix the Next.js 15 build failure: `<Html> should not be imported outside of pages/_document`?
> **Answer:**  
> - **Root Cause:** In Next.js App Router, if a project lacks an `app/not-found.tsx` file, Next.js falls back to its legacy Pages Router default error component (`pages/_error.js`), which imports `<Html>` from `next/document`. In an App Router-only project, this causes a fatal prerendering crash during production build.
> - **Solution:** Created native App Router error handling files:
>   1. `client/src/app/not-found.tsx`: Styled 404 page rendered directly inside the root App Router layout.
>   2. `client/src/app/error.tsx`: Client-side error boundary with a `reset()` retry mechanism.
>   3. `client/src/app/global-error.tsx`: Root-level fallback for layout crashes.  
> Once these files were present, Next.js prerendered all 24 static pages without invoking Pages Router fallbacks.

### Q15: How did you resolve browser autofill desynchronization in React controlled form components?
> **Answer:**  
> - **Problem:** Modern browsers (Chrome, Edge) and password managers (1Password, Bitwarden) inject saved credentials directly into input DOM nodes without always triggering React's synthetic `onChange` events. When users clicked "Sign In" or "Create Account", the component's `useState` object was still `{ email: "", password: "" }`, causing valid submissions to be blocked with *"Please fill in all required fields"*.
> - **Solution:** Updated the form submit handlers to extract values directly from `new FormData(e.currentTarget)` and DOM input properties with fallback to React state:
>   ```typescript
>   const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
>     e.preventDefault();
>     const formEl = e.currentTarget;
>     const formData = new FormData(formEl);
>     const email = ((formData.get("email") as string) || form.email || (formEl.elements.namedItem("email") as HTMLInputElement)?.value || "").trim().toLowerCase();
>     const password = ((formData.get("password") as string) || form.password || (formEl.elements.namedItem("password") as HTMLInputElement)?.value || "").trim();
>     // ...
>   };
>   ```
> Added explicit `autoComplete` attributes (`username email`, `current-password`, `new-password`), ensuring 100% reliability with both manual typing and password manager autofill.

---

## 7. Authentication, Security & Performance

### Q16: How does the custom authentication system in RepoLens work, and how does it prevent security vulnerabilities?
> **Answer:**
> - **Architecture:** Session-based authentication stored in PostgreSQL (`Session` model) and transmitted via an `HTTP-Only` cookie named `session`.
> - **Password Hashing:** Passwords are never stored in plaintext. They are salted and hashed using `bcrypt` with a work factor (salt rounds) of 10.
> - **Secure Cookie Configuration:**
>   ```typescript
>   const isHttps = req.headers.get("x-forwarded-proto") === "https" || req.url.startsWith("https://");
>   cookieStore.set({
>       name: "session",
>       value: session.token,
>       httpOnly: true,
>       secure: process.env.NODE_ENV === "production" && isHttps,
>       sameSite: "lax",
>       path: "/",
>       expires: session.expiresAt,
>   });
>   ```
>   - `httpOnly: true`: Prevents client-side JavaScript access, defending against Cross-Site Scripting (XSS) session theft.
>   - `sameSite: "lax"`: Protects against Cross-Site Request Forgery (CSRF).
>   - `secure: isProduction && isHttps`: Ensures cookies are transmitted over TLS in production while allowing local testing over plain HTTP without cookie drops.
> - **Route Protection:** Next.js Edge Middleware (`middleware.ts`) inspects the `session` cookie on all protected routes and redirects unauthorized requests to `/sign-in`.

### Q17: How did you solve client-side photo upload payload limits without violating Supabase Storage RLS?
> **Answer:**
> - **Problem:** When uploading large uncompressed profile photos, users either exceeded Next.js Server Action body limits (default 1MB) or encountered 403 Forbidden errors when uploading directly to Supabase Storage due to Row-Level Security (RLS) restrictions on unauthenticated/anonymous bucket creation.
> - **Solution:** Implemented client-side HTML5 Canvas compression before form submission:
>   ```typescript
>   const canvas = document.createElement("canvas");
>   const maxDim = 160;
>   // Computes aspect ratio clamped to max 160px
>   const ctx = canvas.getContext("2d");
>   ctx?.drawImage(img, 0, 0, width, height);
>   const compressed = canvas.toDataURL("image/jpeg", 0.8);
>   ```
>   This resizes any photo down to an 8–12 KB JPEG data URL, safely storing it directly in the `User.imageUrl` database column, bypassing storage bucket dependencies entirely.

---

## 8. Meeting Processing & Media Pipeline

### Q18: Walk through the meeting issue extraction workflow.
> **Answer:**  
> 1. **Audio Ingestion:** Developers upload meeting recordings (`.mp3`, `.m4a`, `.wav`). The file is sanitized, uploaded to Supabase Storage, and recorded in the database with status `PROCESSING`.
> 2. **Transcription via AssemblyAI:** The API submits the audio URL to AssemblyAI with `speaker_labels: true` for speaker diarization.
> 3. **Dialogue Structuring:** The speaker utterances are formatted:
>    ```text
>    Speaker A: We have a latency spike when querying the commits table.
>    Speaker B: We should add an index on projectId and commitDate.
>    ```
> 4. **AI Issue Synthesis:** Gemini 2.0 Flash processes the transcript and returns a structured JSON array of developer issues containing:
>    - `gist`: Topic summary
>    - `headline`: Issue title
>    - `summary`: Detailed context
>    - `speaker`: Who raised the issue
>    - `solution`: Proposed technical solution
> 5. **Database Persistence:** Issues are saved to the `Issue` model and linked to the `Meeting`. The meeting status transitions to `COMPLETED`.

---

## 9. Production Debugging, Trade-Offs & Edge Cases

### Q19: What challenges occurred during deployment to Render, and how did you resolve them?
> **Answer:**  
> Three major production deployment issues were encountered and resolved:
> 1. **`ERESOLVE` Peer Dependency Conflict:**
>    - `@langchain/community` had an optional peer dependency on `@browserbasehq/stagehand` demanding `zod@^3.23.8`, conflicting with `zod@^4.1.11`.
>    - *Fix:* Added `legacy-peer-deps=true` to `.npmrc` and updated the Render build command to `npm install --legacy-peer-deps && npm run build`.
> 2. **Prisma CLI Not Found in Production:**
>    - When `NODE_ENV=production` is set, `npm install` skips `devDependencies`. Because `prisma` was in `devDependencies`, `postinstall: "prisma generate"` failed with `sh: 1: prisma: not found`.
>    - *Fix:* Moved `prisma` into `dependencies` in `package.json`.
> 3. **Tailwind v4 / PostCSS Omission & OOM Crashes:**
>    - Build tools (`@tailwindcss/postcss`, `postcss`, `tailwindcss`, `autoprefixer`) were initially in `devDependencies` and omitted in production.
>    - Furthermore, on Render Free tier (512MB RAM), Next.js's multi-threaded compiler triggered out-of-memory kills.
>    - *Fix:* Moved build compilers into `dependencies`, configured `include=dev` in `.npmrc`, converted `next.config.ts` to native `next.config.mjs`, and added `experimental: { cpus: 1 }` to enforce single-process compilation within memory bounds.

### Q20: What trade-offs were made between Vector Database solutions (e.g. Pinecone vs. pgvector)?
> **Answer:**
> 
> | Criteria | Standalone Vector DB (Pinecone / Qdrant) | Supabase `pgvector` (Chosen) |
> | :--- | :--- | :--- |
> | **Architecture** | Separate service, network hop, independent auth | Unified with relational application data in PostgreSQL |
> | **Relational Joins** | Impossible; requires two-phase queries and manual stitching | Seamless SQL joins between `SourceCodeEmbedding`, `Project`, and `User` |
> | **Transactional Integrity** | Eventual consistency; orphan vectors on project deletion | ACID compliant; `ON DELETE CASCADE` purges vectors when projects are removed |
> | **Cost** | Additional monthly SaaS subscription | Included within existing PostgreSQL infrastructure |
>
> *Conclusion:* For RepoLens, `pgvector` provided relational integrity, zero network hop latency, automatic cascade deletions, and reduced operational complexity without sacrificing vector search quality.

---

## 10. Quick-Fire Behavioral & Architectural Questions

### Q21: How do you measure the latency and cost of LLM calls in production?
> **Answer:**  
> RepoLens has a built-in observability logging helper `trackLLMCall` (`rag-pipeline.ts`):
> Every LLM call records:
> - `feature`: (e.g. `"ask-question"`, `"rerank"`, `"pr-review"`, `"commit-summary"`)
> - `model`: (e.g. `"gemini-2.0-flash"`)
> - `latencyMs`: Elapsed time in milliseconds
> - `promptTokens` & `completionTokens`: Token consumption metrics
> - `projectId`: Associated project
> 
> Logging operations are non-blocking (wrapped in silent try/catch blocks) so that observability failures never compromise user-facing actions.

### Q22: If you had another sprint to improve RepoLens, what would you build next?
> **Answer:**
> 1. **Tree-sitter AST Chunking:** Replace fixed character/file slicing with Abstract Syntax Tree (AST) chunking via Tree-sitter to break code into discrete logical units (classes, methods, interfaces).
> 2. **GitHub Webhook Live Sync:** Implement real-time incremental vector updates on `push` events rather than polling, keeping codebase vectors in sync with `main`.
> 3. **HNSW Vector Indexing:** Add Hierarchical Navigable Small World (`HNSW`) indexing to `summaryEmbedding` in PostgreSQL to scale nearest-neighbor search to millions of code vectors with logarithmic search time.
> 4. **Automated PR Bot Comments:** Expand the PR review agent to post structured line-by-line review comments directly on GitHub pull requests using Octokit authenticated as a GitHub App.

---

*Document generated for RepoLens engineering reviews and technical interviews.*
