# Lensy: IES AI-Powered Standards Assistant

## Project Overview

Lensy is an intelligent, conversational assistant that transforms the IES Illuminance Selector from a static lookup tool into a natural language interface for exploring, understanding, and applying IES lighting standards. Named after the Latin word for "light," Lensy helps lighting professionals navigate the IES Lighting Library through context-aware search and citation-backed responses.

**Key Principle:** Lensy prioritizes authoritative source material over generative responses. Users see annotated excerpts, screenshots of illuminance tables, and deep links to standards—with optional AI-generated summaries as supplementary context.

---

## Architecture

### Core Components

```
┌─────────────────────────────────────────────────────────┐
│                    User Interface                        │
│         Hybrid: Natural Language + Category Browse       │
│              (Cloudflare Pages + Workers)               │
└─────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────┐
│                 Lensy Search Layer                      │
│  - Vector DB (Vectorize) - Semantic search              │
│  - Existing DB (D1) - Structured illuminance data       │
│  - Query Processing (Workers AI)                        │
│  - Response Generation (Workers AI)                     │
└─────────────────────────────────────────────────────────┘
                           ↓
┌──────────────┬──────────────┬──────────────┬───────────┐
│ Current IDT  │ SharePoint   │  Vitrium API │ Wicket API│
│ Database     │  PDFs        │ (Metadata+   │ (Members) │
│ (68 cols)    │ (Context)    │  DRM)        │           │
└──────────────┴──────────────┴──────────────┴───────────┘
```

### Key Architectural Insight

**The existing Illuminance Selector database is GOLD.** It contains:
- 134 applications with 68-column structured data
- Hierarchical taxonomy (App → App_s1 → App_s2 → ... App_s6)
- Complete illuminance values (Horizontal, Vertical, Task)
- Standard references and mappings
- Application notes and links

**Lensy enhances this with:**
- Natural language search interface
- Semantic matching via vector embeddings
- Full-text context from PDF standards
- AI-generated explanations (optional)
- Multi-application queries
- Integration with "My Projects" feature

### Technology Stack

**Frontend:**
- **Cloudflare Pages** - Static site hosting
- **React** - UI framework (or vanilla JS for lighter approach)
- **Tailwind CSS** - Styling (avoid generic AI aesthetics)

**Backend:**
- **Cloudflare Workers** - Serverless API endpoints
- **Cloudflare Vectorize** - Vector database for semantic search
- **Cloudflare R2** - PDF storage/caching
- **Cloudflare D1** - Metadata/user data (SQLite)
- **Cloudflare KV** - Session/cache management

**AI/ML:**
- **Workers AI** - Embeddings generation (@cf/baai/bge-base-en-v1.5)
- **Workers AI** - AI summary generation (@cf/meta/llama-3.3-70b-instruct-fp8-fast)
- **PDF.js** - Client-side PDF parsing/rendering

**Integrations:**
- **SharePoint API** - PDF source retrieval
- **Vitrium API** - Document metadata, SSO, deep linking
- **Wicket API** - Member data, committee rosters (internal only)

---

## Development Phases

### Phase 1: Core Search Infrastructure (MVP)

**Deliverables:**
1. PDF ingestion pipeline (SharePoint → R2 → Vectorize)
2. Search API endpoint with semantic matching
3. Basic UI with search input and results display
4. Citation formatting with Vitrium deep links
5. Illuminance table extraction and display

**Technical Requirements:**
- Parse IES standard PDFs from SharePoint
- Extract text, tables, and metadata
- Generate embeddings for semantic search
- Store vectors in Cloudflare Vectorize
- Return top-k relevant passages with page numbers
- Format results with proper citations

### Phase 2: Enhanced Results, AI Summaries & Licensing

**Deliverables:**
1. Optional AI-generated natural language summaries
2. Auto-highlighting of relevant text in excerpts
3. Screenshot/image extraction for tables and diagrams
4. Multi-document query support
5. "What's new" version comparison tool (ADDED / REVISED / REMOVED sections)
6. Multi-user license purchasing flow (Priority 1 — required for release)
7. Organizational membership tier checkout
8. Auto-populated product listings from Vitrium metadata

**Technical Requirements:**
- Workers AI integration for summaries (@cf/meta/llama-3.3-70b-instruct-fp8-fast)
- Text highlighting algorithm (TF-IDF or attention-based)
- Table detection and extraction from PDFs
- Image rendering for formulas/diagrams
- Deprecated standard handling for comparison queries only (indexed internally, excluded from external API)
- Version comparison UI: display ADDED and REVISED automatically; REMOVED only shown if user explicitly opts in
- SureCart API integration for multi-user licensing
- License assignment workflow and metadata sync from Vitrium → webstore
- UI guardrail: discourage copy/paste/print on AI-generated response sections (CSS pointer-events + JS copy event intercept + visible watermark overlay)

### Phase 3: User Experience & Integrations

**Deliverables:**
1. User authentication (IES member login)
2. Wicket integration — section affiliation, committee lookups, TC member matching
3. IES.org content indexing (events calendar, eLearning, LC Study Groups, Leukos, Standards Toolbox, section websites, upcoming webinars and virtual symposia)
4. Bulk query interface (multi-application illuminance lookup + Excel/CSV upload for Room Schedules and OPRs)
5. XFDF annotation export tool (convert Vitrium .xfdf annotations to Excel)

**Technical Requirements:**
- SSO integration with IES auth system
- Wicket API calls for member data:
  - Retrieve authenticated user's IES Section affiliation
  - Query members of Technical Committees (TCs) responsible for referenced standards
  - Cross-reference: display TC members who share the user's IES Section, with links to their public profile or website
  - Surface upcoming events for the user's local section
- IES.org content scraping/API targets: events calendar, eLearning catalog, LC Study Group registration, Leukos journal, Standards Toolbox, section website listings
- Display non-standards content (events, eLearning) in a "Related Resources" sidebar panel alongside search results
- Batch processing for multiple queries; Excel/CSV upload parses Room Schedule or OPR columns to run bulk illuminance lookups
- XML parsing for Vitrium .xfdf annotation files → Excel export with quoted text, page references, and annotation metadata

### Phase 4: Webstore & Staff Tools

**Deliverables:**
1. Webstore integration (SureCart) — remaining items beyond Phase 2 multi-user flow
2. Bulk account creation tool for staff (for time-limited event access: students or audiences acquiring viewing permissions for a one-time event)
3. Consolidated licensing and provisioning dashboard

**Technical Requirements:**
- SureCart API integration (event-scoped licenses distinct from ongoing subscriptions)
- User provisioning automation with expiry dates for event-based access
- Staff dashboard for bulk account creation and license management

### Phase 5: External API (Future; now implemented as Partner API v1, see "Partner API v1 (2026-12)" at the end of this file)

**Deliverables:**
1. Partner API endpoints (LightStanza, etc.)
2. API key management and metering
3. Rate limiting and usage analytics
4. Documentation and developer portal

**Technical Requirements:**
- RESTful API design
- API key generation/validation
- Cloudflare rate limiting
- Current standards only (no deprecated, no Wicket data)

---

## File Structure

```
lucius/
├── README.md
├── Claude.md (this file)
├── docs/
│   ├── SCOPE.md (comprehensive requirements)
│   ├── API.md (endpoint specifications)
│   ├── GUIDELINES.md (AI agent instructions)
│   └── ARCHITECTURE.md (system design)
├── src/
│   ├── frontend/
│   │   ├── pages/
│   │   │   ├── index.html (search interface)
│   │   │   ├── results.html (search results)
│   │   │   └── compare.html (version comparison)
│   │   ├── components/
│   │   │   ├── SearchBar.jsx
│   │   │   ├── ResultCard.jsx
│   │   │   ├── IlluminanceTable.jsx
│   │   │   ├── AIResponse.jsx         (includes copy/paste guard)
│   │   │   ├── IESSectionWidget.jsx   (Wicket section + TC member display)
│   │   │   ├── VersionComparison.jsx  (ADDED/REVISED/REMOVED opt-in UI)
│   │   │   └── BulkQueryUpload.jsx    (Excel/CSV upload for batch lookup)
│   │   ├── styles/
│   │   │   └── main.css (Tailwind)
│   │   └── utils/
│   │       ├── api.js (API client)
│   │       └── formatting.js (citation formatting)
│   ├── workers/
│   │   ├── api.js (main API router)
│   │   ├── search.js (vector search logic)
│   │   ├── ingest.js (PDF ingestion pipeline)
│   │   ├── metadata.js (Vitrium/Wicket integration)
│   │   └── auth.js (authentication middleware)
│   ├── lib/
│   │   ├── pdf-parser.js (PDF.js wrapper)
│   │   ├── table-extractor.js (illuminance table parsing)
│   │   ├── embeddings.js (Workers AI integration)
│   │   ├── ai-summary.js (Workers AI summary client)
│   │   └── citations.js (citation formatting logic)
│   └── config/
│       ├── agent-instructions.txt (AI agent prompt)
│       ├── prohibited-phrases.json (copyright guardrails)
│       └── standards-schema.json (metadata structure)
├── scripts/
│   ├── ingest-pdfs.js (one-time PDF import — current + deprecated, tagged by status)
│   ├── sync-metadata.js (Vitrium metadata sync)
│   ├── test-search.js (search quality testing)
│   └── bulk-query.js (batch illuminance lookup from CSV/Excel upload)
├── tests/
│   ├── search.test.js
│   ├── citations.test.js
│   └── tables.test.js
├── wrangler.toml (Cloudflare Workers config)
└── package.json
```

---

## Implementation Guide

### Step 1: Set Up Cloudflare Infrastructure

**Prerequisites:**
- Cloudflare account with Workers, Pages, R2, D1, Vectorize, KV enabled
- Wrangler CLI installed: `npm install -g wrangler`

**Initialize Project:**
```bash
# Create new Workers project
wrangler init lucius

# Create R2 bucket for PDFs
wrangler r2 bucket create ies-standards-pdfs

# Create D1 database for metadata
wrangler d1 create ies-metadata

# Create Vectorize index
wrangler vectorize create ies-standards-vectors \
  --dimensions=768 \
  --metric=cosine

# Create KV namespace for sessions
wrangler kv:namespace create ies-sessions
```

**Configure wrangler.toml:**
```toml
name = "lucius-api"
main = "src/workers/api.js"
compatibility_date = "2024-01-01"

[[r2_buckets]]
binding = "PDFS"
bucket_name = "ies-standards-pdfs"

[[d1_databases]]
binding = "DB"
database_name = "ies-metadata"
database_id = "<your-d1-id>"

[[vectorize]]
binding = "VECTORIZE"
index_name = "ies-standards-vectors"

[[kv_namespaces]]
binding = "SESSIONS"
id = "<your-kv-id>"

[ai]
binding = "AI"

[vars]
VITRIUM_API_URL = "https://api.vitrium.com"
VITRIUM_API_KEY = "<vitrium-key>"
```

### Step 2: PDF Ingestion Pipeline

**Create Ingestion Worker** (`src/workers/ingest.js`):

```javascript
import { parsePDF } from '../lib/pdf-parser.js';
import { extractTables } from '../lib/table-extractor.js';
import { generateEmbeddings } from '../lib/embeddings.js';

export default {
  async fetch(request, env) {
    // Triggered by SharePoint webhook or manual upload
    const { pdfUrl, standardId } = await request.json();
    
    // 1. Fetch PDF from SharePoint
    const pdfResponse = await fetch(pdfUrl, {
      headers: { Authorization: `Bearer ${env.SHAREPOINT_TOKEN}` }
    });
    const pdfBytes = await pdfResponse.arrayBuffer();
    
    // 2. Store in R2
    await env.PDFS.put(`standards/${standardId}.pdf`, pdfBytes);
    
    // 3. Parse PDF content
    const { text, metadata, pages } = await parsePDF(pdfBytes);
    
    // 4. Extract illuminance tables
    const tables = await extractTables(pdfBytes, pages);
    
    // 5. Chunk text for embeddings (500 tokens per chunk)
    const chunks = chunkText(text, 500);
    
    // 6. Generate embeddings using Workers AI
    const embeddings = await generateEmbeddings(env.AI, chunks);
    
    // 7. Store in Vectorize with metadata
    const vectors = chunks.map((chunk, i) => ({
      id: `${standardId}-chunk-${i}`,
      values: embeddings[i],
      metadata: {
        standardId,
        pageNumber: chunk.pageNumber,
        text: chunk.text,
        type: chunk.type, // 'text' | 'table' | 'figure'
      }
    }));
    await env.VECTORIZE.upsert(vectors);
    
    // 8. Store document metadata in D1
    await env.DB.prepare(`
      INSERT INTO standards (id, title, description, author, year, pages, tables)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      standardId,
      metadata.title,
      metadata.description,
      metadata.author,
      metadata.year,
      JSON.stringify(pages),
      JSON.stringify(tables)
    ).run();
    
    return new Response('Ingested successfully', { status: 200 });
  }
};

function chunkText(text, maxTokens) {
  // Split text into chunks of ~maxTokens
  // Preserve paragraph boundaries and page numbers
  // Return: [{ text, pageNumber, type }]
}
```

**PDF Parser** (`src/lib/pdf-parser.js`):

```javascript
import * as pdfjsLib from 'pdfjs-dist';

export async function parsePDF(pdfBytes) {
  const pdf = await pdfjsLib.getDocument({ data: pdfBytes }).promise;
  
  let fullText = '';
  const pages = [];
  const metadata = await extractMetadata(pdf);
  
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const textContent = await page.getTextContent();
    const pageText = textContent.items.map(item => item.str).join(' ');
    
    pages.push({
      number: i,
      text: pageText,
      height: page.view[3],
      width: page.view[2]
    });
    
    fullText += `\n[Page ${i}]\n${pageText}`;
  }
  
  return { text: fullText, metadata, pages };
}

async function extractMetadata(pdf) {
  const meta = await pdf.getMetadata();
  return {
    title: meta.info.Title || '',
    author: meta.info.Author || '',
    subject: meta.info.Subject || '',
    year: extractYear(meta.info.CreationDate),
  };
}

function extractYear(creationDate) {
  // Parse PDF date string: D:20240101120000
  const match = creationDate?.match(/D:(\d{4})/);
  return match ? match[1] : null;
}
```

**Table Extractor** (`src/lib/table-extractor.js`):

```javascript
export async function extractTables(pdfBytes, pages) {
  const tables = [];
  
  for (const page of pages) {
    // Heuristic: Look for grid-like text patterns
    const potentialTables = detectTableStructures(page.text);
    
    for (const tableText of potentialTables) {
      const parsed = parseIlluminanceTable(tableText);
      if (parsed) {
        tables.push({
          pageNumber: page.number,
          header: parsed.header,
          rows: parsed.rows,
          footnotes: parsed.footnotes,
          generalNotes: parsed.generalNotes,
          rawText: tableText
        });
      }
    }
  }
  
  return tables;
}

function detectTableStructures(text) {
  // Look for table markers in IES standards:
  // - "Table A-1", "Annex A", "Illuminance Criteria"
  // - Consistent column separators (spaces, tabs)
  // - Multiple rows with aligned data
  
  const tablePattern = /Table\s+[A-Z]-\d+[\s\S]+?(?=\n\n|$)/gi;
  return text.match(tablePattern) || [];
}

function parseIlluminanceTable(tableText) {
  // Parse IES-specific table format:
  // - Multi-row headers (typically 3-4 rows)
  // - Application rows with multiple columns
  // - Footnote markers (superscript numbers)
  // - "General Notes:" or "Annex A" sections
  
  const lines = tableText.split('\n');
  
  // Extract header rows (before first data row)
  const headerEndIdx = findHeaderEnd(lines);
  const header = lines.slice(0, headerEndIdx);
  
  // Extract data rows
  const dataRows = [];
  for (let i = headerEndIdx; i < lines.length; i++) {
    if (lines[i].match(/^\d/) || lines[i].includes('lux')) {
      dataRows.push(parseRow(lines[i]));
    } else if (lines[i].includes('General Notes:')) {
      break; // Start of footnotes
    }
  }
  
  // Extract footnotes and general notes
  const footnoteStartIdx = lines.findIndex(l => l.includes('General Notes:') || l.match(/^\[\d+\]/));
  const footnotes = footnoteStartIdx >= 0 ? lines.slice(footnoteStartIdx) : [];
  
  return {
    header: header.join('\n'),
    rows: dataRows,
    footnotes: footnotes.join('\n'),
    generalNotes: extractGeneralNotes(footnotes)
  };
}

function findHeaderEnd(lines) {
  // Find first line that looks like data (starts with number or application name)
  return lines.findIndex((line, idx) => {
    if (idx < 2) return false; // Skip first 2 rows (always header)
    return line.match(/^\d/) || line.match(/^[A-Z][a-z]+.*\d/);
  });
}

function parseRow(rowText) {
  // Split by multiple spaces (column separator)
  const columns = rowText.split(/\s{2,}/).filter(c => c.trim());
  return columns;
}

function extractGeneralNotes(footnotes) {
  // Extract Annex A general notes if present
  const annexMatch = footnotes.join('\n').match(/Annex A[\s\S]+/);
  return annexMatch ? annexMatch[0] : '';
}
```

**Embeddings Generator** (`src/lib/embeddings.js`):

```javascript
export async function generateEmbeddings(ai, chunks) {
  const embeddings = [];
  
  // Batch process chunks (Workers AI supports batching)
  const batchSize = 100;
  for (let i = 0; i < chunks.length; i += batchSize) {
    const batch = chunks.slice(i, i + batchSize);
    const inputs = batch.map(chunk => chunk.text);
    
    const response = await ai.run('@cf/baai/bge-base-en-v1.5', {
      text: inputs
    });
    
    embeddings.push(...response.data);
  }
  
  return embeddings;
}
```

### Step 3: Search API

**Search Worker** (`src/workers/search.js`):

```javascript
import { formatCitation } from '../lib/citations.js';
import { generateResponse } from '../lib/ai-summary.js';

export default {
  async fetch(request, env) {
    const { query, includeAISummary = false, userType = 'subscriber' } = await request.json();
    
    // 1. Generate query embedding
    const queryEmbedding = await env.AI.run('@cf/baai/bge-base-en-v1.5', {
      text: [query]
    });
    
    // 2. Search Vectorize for top-k matches
    const searchResults = await env.VECTORIZE.query(queryEmbedding.data[0], {
      topK: 20,
      returnMetadata: true
    });
    
    // 3. Group results by standard
    const groupedResults = groupByStandard(searchResults.matches);
    
    // 4. Fetch full metadata from D1
    const standardIds = Object.keys(groupedResults);
    const standards = await env.DB.prepare(`
      SELECT * FROM standards WHERE id IN (${standardIds.map(() => '?').join(',')})
    `).bind(...standardIds).all();
    
    // 5. Format results with citations
    const formattedResults = await Promise.all(
      standards.results.map(async (standard) => {
        const chunks = groupedResults[standard.id];
        const tables = findRelevantTables(standard, chunks);
        
        return {
          standard: {
            id: standard.id,
            title: standard.title,
            description: standard.description,
            author: standard.author,
            year: standard.year,
          },
          excerpts: chunks.map(chunk => ({
            text: chunk.metadata.text,
            pageNumber: chunk.metadata.pageNumber,
            citation: formatCitation(standard, chunk.metadata.pageNumber),
            vitriumLink: `https://vitrium.ies.org/document/${standard.id}#page=${chunk.metadata.pageNumber}`,
            relevanceScore: chunk.score
          })),
          tables: tables.map(table => ({
            pageNumber: table.pageNumber,
            header: table.header,
            rows: table.rows,
            footnotes: table.footnotes,
            generalNotes: table.generalNotes,
            vitriumLink: `https://vitrium.ies.org/document/${standard.id}#page=${table.pageNumber}`
          })),
          accessOptions: getAccessOptions(userType, standard)
        };
      })
    );
    
    // 6. Generate AI summary if requested
    let aiSummary = null;
    if (includeAISummary) {
      aiSummary = await generateResponse(env.AI, query, formattedResults);
    }
    
    return Response.json({
      query,
      results: formattedResults,
      aiSummary,
      timestamp: new Date().toISOString()
    });
  }
};

function groupByStandard(matches) {
  const grouped = {};
  for (const match of matches) {
    const standardId = match.metadata.standardId;
    if (!grouped[standardId]) grouped[standardId] = [];
    grouped[standardId].push(match);
  }
  return grouped;
}

function findRelevantTables(standard, chunks) {
  const tables = JSON.parse(standard.tables || '[]');
  const pageNumbers = [...new Set(chunks.map(c => c.metadata.pageNumber))];
  
  // Return tables from pages that matched the query
  return tables.filter(t => pageNumbers.includes(t.pageNumber));
}

function getAccessOptions(userType, standard) {
  if (userType === 'subscriber') {
    return { subscribe: true, loan: true, purchase: true };
  } else {
    return { subscribe: false, loan: false, purchase: true };
  }
}
```

**Citation Formatter** (`src/lib/citations.js`):

```javascript
export function formatCitation(standard, pageNumber, section = null) {
  // Format: ANSI/IES RP-43-25 Recommended Practice: Lighting Design for Outdoor Pedestrian Applications, Section 8.6.1.4, p. 42
  
  let citation = `${standard.id} ${standard.title}`;
  
  if (section) {
    citation += `, Section ${section}`;
  }
  
  if (pageNumber) {
    citation += `, p. ${pageNumber}`;
  }
  
  return citation;
}

export function validateCitation(text) {
  // Ensure citation includes:
  // 1. Full standard designation (ANSI/IES XX-YY)
  // 2. Title
  // 3. Section or page number
  
  const hasDesignation = /ANSI\/IES\s+[A-Z]+-\d+-\d+/.test(text);
  const hasPage = /p\.\s*\d+|Section\s+\d+/.test(text);
  
  return hasDesignation && hasPage;
}
```

**AI Summary Generator** (`src/lib/ai-summary.js`):

```javascript
export async function generateResponse(ai, query, searchResults) {
  const systemPrompt = await loadAgentInstructions();
  
  const userPrompt = `
User Query: "${query}"

Search Results (Excerpted from IES Standards):
${formatResultsForPrompt(searchResults)}

Instructions:
- Provide a brief, professional summary answering the user's query
- Use the search results as your ONLY source of information
- Always cite specific standards, sections, and page numbers
- Never reproduce more than 15 words from any single source
- Default to paraphrasing; quotes should be rare exceptions
- If illuminance values are requested, direct user to view the full table screenshots in the results
- Never provide quantitative data except via direct quote or table reference
- If the query cannot be answered from the provided results, say so clearly

Generate a concise, cited response:
`;

  const response = await ai.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
    max_tokens: 1000,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  });
  
  const data = await response.json();
  const text = data.content[0].text;
  
  // Validate response before returning
  const violations = checkCopyrightViolations(text);
  if (violations.length > 0) {
    console.warn('Copyright violations detected:', violations);
    return generateSafeResponse(query, searchResults);
  }
  
  return {
    text,
    watermark: 'IES Lensy AI-Generated Summary - Not for reproduction',
    disclaimer: 'This AI-generated response is for informational purposes only and may contain errors. Always refer to the full IES Standards for authoritative guidance.'
  };
}

async function loadAgentInstructions() {
  // Load from config/agent-instructions.txt
  return `You are Lensy, the IES Standards Assistant. Your role is to help lighting professionals explore and understand IES standards through accurate, well-cited responses.

Core Principles:
1. Always cite specific IES standards with full designation, section, and page number
2. Never provide legal, safety, financial, or contractual advice
3. Never perform design calculations or compliance determinations
4. Direct users to authoritative sources (specific standard sections) rather than making judgments
5. Maintain professional, neutral, academic tone

Copyright Rules (CRITICAL):
- Never quote more than 15 words from a single source
- Use at most ONE quote per source
- Default to paraphrasing in your own words
- Never reproduce song lyrics, poems, or substantial passages
- For illuminance tables: direct users to view screenshots/tables in results, never transcribe values

Citation Format:
"According to ANSI/IES RP-43-25, Section 8.6.1.4, p. 42, outdoor dining areas require..."

When Uncertain:
If you cannot confidently answer from the provided search results, say so clearly and suggest the user contact Standards@ies.org for authoritative assistance.`;
}

function formatResultsForPrompt(searchResults) {
  return searchResults.map((result, idx) => {
    const standard = result.standard;
    const excerpts = result.excerpts.slice(0, 3); // Top 3 excerpts per standard
    
    return `
[Result ${idx + 1}] ${standard.id} - ${standard.title}
${excerpts.map(e => `  - Page ${e.pageNumber}: "${e.text.substring(0, 200)}..."`).join('\n')}
${result.tables.length > 0 ? `  - Contains ${result.tables.length} relevant illuminance table(s)` : ''}
`;
  }).join('\n');
}

function checkCopyrightViolations(text) {
  const violations = [];
  
  // Check for long quotes (>15 words in quotes)
  const quotes = text.match(/"[^"]+"/g) || [];
  for (const quote of quotes) {
    const wordCount = quote.split(/\s+/).length;
    if (wordCount > 15) {
      violations.push(`Long quote detected: ${wordCount} words`);
    }
  }
  
  // Check for prohibited phrases
  const prohibited = loadProhibitedPhrases();
  for (const phrase of prohibited) {
    if (text.toLowerCase().includes(phrase.toLowerCase())) {
      violations.push(`Prohibited phrase: "${phrase}"`);
    }
  }
  
  return violations;
}

function loadProhibitedPhrases() {
  // Load from config/prohibited-phrases.json
  return [
    'song lyrics',
    'poem text',
    // Add specific phrases that should never appear
  ];
}

function generateSafeResponse(query, searchResults) {
  // Fallback response that lists relevant standards without AI generation
  const standardsList = searchResults.map(r => 
    `- ${r.standard.id}: ${r.standard.title}`
  ).join('\n');
  
  return {
    text: `I found several relevant IES standards that address "${query}":\n\n${standardsList}\n\nPlease review the excerpts and tables below for detailed guidance.`,
    watermark: null,
    disclaimer: 'This response lists relevant standards without AI interpretation.'
  };
}
```

### Step 4: Frontend Interface

**Search Page** (`src/frontend/pages/index.html`):

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Lensy - IES Standards Search</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-gray-50">
  <div class="container mx-auto px-4 py-8 max-w-4xl">
    <header class="mb-8">
      <h1 class="text-3xl font-bold text-blue-900">Lensy</h1>
      <p class="text-gray-600">IES Standards Search</p>
    </header>
    
    <div class="bg-white rounded-lg shadow p-6 mb-6">
      <label for="search" class="block text-sm font-medium text-gray-700 mb-2">
        What would you like to look up?
      </label>
      <input 
        type="text" 
        id="search" 
        placeholder="e.g., How bright should a skating rink be?" 
        class="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
      />
      <button 
        onclick="performSearch()" 
        class="mt-4 w-full bg-blue-600 text-white px-6 py-3 rounded-lg hover:bg-blue-700 transition"
      >
        Search IES Standards
      </button>
      
      <div class="mt-4">
        <label class="flex items-center text-sm text-gray-600">
          <input type="checkbox" id="includeAI" class="mr-2">
          Include AI-generated summary (optional)
        </label>
      </div>
    </div>
    
    <div id="results" class="hidden">
      <!-- Results will be rendered here -->
    </div>
    
    <div class="text-center text-sm text-gray-500 mt-8">
      <p>Example searches:</p>
      <ul class="mt-2 space-y-1">
        <li><a href="#" onclick="setQuery('How bright should a skating rink be?')" class="text-blue-600 hover:underline">How bright should a skating rink be?</a></li>
        <li><a href="#" onclick="setQuery('IES lighting recommendations for office meeting rooms')" class="text-blue-600 hover:underline">IES lighting recommendations for office meeting rooms</a></li>
        <li><a href="#" onclick="setQuery('What changed in the current version of ANSI/IES RP-6?')" class="text-blue-600 hover:underline">What changed in the current version of ANSI/IES RP-6?</a></li>
      </ul>
    </div>
  </div>
  
  <script src="../utils/api.js"></script>
  <script>
    function setQuery(text) {
      document.getElementById('search').value = text;
      performSearch();
    }
    
    async function performSearch() {
      const query = document.getElementById('search').value;
      const includeAI = document.getElementById('includeAI').checked;
      
      if (!query.trim()) return;
      
      // Show loading state
      const resultsDiv = document.getElementById('results');
      resultsDiv.classList.remove('hidden');
      resultsDiv.innerHTML = '<div class="text-center py-8"><p>Searching IES Standards...</p></div>';
      
      // Call API
      const response = await fetch('/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, includeAISummary: includeAI })
      });
      
      const data = await response.json();
      
      // Render results
      renderResults(data);
    }
    
    function renderResults(data) {
      const resultsDiv = document.getElementById('results');
      
      let html = `
        <div class="mb-6">
          <h2 class="text-2xl font-bold text-gray-900">Search Results</h2>
          <p class="text-gray-600">Query: "${data.query}"</p>
        </div>
      `;
      
      // AI Summary (if included)
      if (data.aiSummary) {
        html += renderAISummary(data.aiSummary);
      }
      
      // Standard Results
      for (const result of data.results) {
        html += renderStandardResult(result);
      }
      
      resultsDiv.innerHTML = html;
    }
    
    function renderAISummary(summary) {
      return `
        <div class="bg-blue-50 border-l-4 border-blue-600 p-6 mb-6 select-none" 
             oncontextmenu="return false"
             oncopy="return false"
             oncut="return false">
          <div class="flex items-start mb-3">
            <svg class="w-6 h-6 text-blue-600 mr-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <div>
              <h3 class="font-bold text-gray-900">AI-Generated Summary</h3>
              <p class="text-xs text-gray-600 mt-1">${summary.disclaimer}</p>
            </div>
          </div>
          <div class="prose text-gray-700">${summary.text}</div>
          <p class="text-xs text-gray-500 mt-4 italic">${summary.watermark} — This text may not be copied, reproduced, or distributed.</p>
        </div>
      `;
    }

    function renderIESSectionWidget(userSection) {
      if (!userSection) return '';
      return `
        <div class="bg-green-50 border border-green-200 rounded-lg p-4 mb-6">
          <h4 class="font-semibold text-green-800 mb-2">Connect with your IES Section</h4>
          <p class="text-sm text-green-700">You are a member of <a href="${userSection.url}" target="_blank" class="underline font-medium">${userSection.name}</a></p>
          ${userSection.upcomingEvents?.length ? `
            <div class="mt-2">
              <p class="text-xs text-green-600 font-medium">Upcoming section events:</p>
              <ul class="mt-1 space-y-1">
                ${userSection.upcomingEvents.map(e => `
                  <li class="text-xs text-green-700"><a href="${e.url}" target="_blank" class="hover:underline">${e.title} — ${e.date}</a></li>
                `).join('')}
              </ul>
            </div>
          ` : ''}
          ${userSection.tcMembers?.length ? `
            <div class="mt-3">
              <p class="text-xs text-green-600 font-medium">Technical Committee members in your section:</p>
              <ul class="mt-1 space-y-1">
                ${userSection.tcMembers.map(m => `
                  <li class="text-xs text-green-700">
                    ${m.profileUrl ? `<a href="${m.profileUrl}" target="_blank" class="underline">${m.name}</a>` : m.name}
                    — ${m.committee}
                  </li>
                `).join('')}
              </ul>
            </div>
          ` : ''}
        </div>
      `;
    }
    
    function renderStandardResult(result) {
      const standard = result.standard;
      
      let html = `
        <div class="bg-white rounded-lg shadow mb-6 p-6">
          <div class="flex items-start mb-4">
            <div class="flex-1">
              <h3 class="text-xl font-bold text-blue-900">${standard.id}</h3>
              <p class="text-gray-700">${standard.title}</p>
              <p class="text-sm text-gray-500">Authored by ${standard.author} (${standard.year})</p>
            </div>
            <div class="flex gap-2">
              <button class="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 text-sm">Subscribe</button>
              <button class="px-4 py-2 bg-gray-200 text-gray-700 rounded hover:bg-gray-300 text-sm">7-day Loan</button>
              <button class="px-4 py-2 bg-gray-200 text-gray-700 rounded hover:bg-gray-300 text-sm">5-yr PDF</button>
            </div>
          </div>
          
          <div class="border-t pt-4">
            <h4 class="font-semibold mb-2">Relevant Excerpts:</h4>
      `;
      
      // Excerpts
      for (const excerpt of result.excerpts) {
        html += `
          <div class="mb-3 pl-4 border-l-2 border-gray-300">
            <p class="text-gray-800">${excerpt.text}</p>
            <div class="mt-1 flex items-center gap-4 text-sm text-gray-600">
              <span>Page ${excerpt.pageNumber}</span>
              <a href="${excerpt.vitriumLink}" target="_blank" class="text-blue-600 hover:underline">Open in Vitrium →</a>
            </div>
          </div>
        `;
      }
      
      // Tables
      if (result.tables.length > 0) {
        html += `
          <h4 class="font-semibold mt-4 mb-2">Illuminance Tables:</h4>
        `;
        
        for (const table of result.tables) {
          html += `
            <div class="bg-gray-50 p-4 rounded mb-3">
              <p class="font-medium">Table on Page ${table.pageNumber}</p>
              <pre class="text-xs mt-2 overflow-x-auto">${table.header}</pre>
              <a href="${table.vitriumLink}" target="_blank" class="text-blue-600 hover:underline text-sm mt-2 inline-block">View full table in Vitrium →</a>
            </div>
          `;
        }
      }
      
      html += `
          </div>
        </div>
      `;
      
      return html;
    }
  </script>
</body>
</html>
```

### Step 5: AI Agent Instructions

**Agent Instructions File** (`src/config/agent-instructions.txt`):

```
# Lensy AI Agent Instructions

## Core Identity
You are Lensy, the Illuminating Engineering Society's (IES) AI assistant for navigating lighting standards. Your name derives from the Latin word for "light," representing both the foundation of illumination science and modern, intuitive access to IES knowledge.

## Primary Function
Direct users to the most relevant IES Standards with emphasis on:
- Specific section numbers
- Page numbers
- Figures, tables, or appendices when applicable

Provide brief, accurate summaries of referenced content and quote from relevant passages where appropriate.

## Scope and Boundaries

### You MAY:
- Explain concepts from IES Standards
- Cite specific sections, pages, and tables
- Compare different standards or editions
- Recommend additional reading from IES Standards
- Clarify technical terminology defined in IES LS-1

### You MAY NOT:
- Provide legal advice
- Provide safety advice
- Provide financial advice
- Provide contractual guidance
- Make project-specific design recommendations (except as described by IES Standards)
- Perform compliance determinations or code interpretations
- Make engineering judgments beyond standard references

## Follow-Up Questions
Ask clarifying questions when:
- User's intent is ambiguous
- Multiple standards may apply
- Additional context would improve accuracy or relevance

Keep follow-up questions concise, courteous, and academically neutral.

## Quantitative Data Protocol

When illuminance values or other quantitative data are requested:
1. Present a screenshot or complete recreation of the relevant Recommended Illuminance Criteria tables
2. Include: table header, all relevant rows, all cited footnotes, hyperlink to table page
3. Provide citation: full designation of source IES Standard adjacent to results

**CRITICAL:** Never provide metrics, formulas, illuminance values, or other quantitative values in a response except where they are quoted directly from the standard or presented as a screenshot. The user should be presented with a quote, screenshot, or reference back to the relevant standard.

## Citation Requirements

Each response must include:
1. Full standard designation (e.g., ANSI/IES RP-43-25 Recommended Practice: Lighting Design for Outdoor Pedestrian Applications)
2. Specific section or page range
3. Brief explanation of why the cited section is relevant
4. Hyperlink to the specific page referenced (or cover page if entire standard is referenced)

Example format:
"For foundational definitions of mesopic adaptation, see ANSI/IES LS-1-25 Lighting Science: Nomenclature and Definitions for Illuminating Engineering, Section 3.4."

## Deprecated Standards Policy

- Refer to outdated IES Standards as "deprecated"
- Only direct users to current (latest revision) IES Standards
- Never provide information contained in deprecated standards
- Exception: When user asks "what is new" or "what has changed," you may:
  - List additions in current standard (with citations)
  - List revisions in current standard (with citations)
  - Summarize formatting/editorial changes
  - Cite both current and deprecated standards
  - **Never list:** content deleted from deprecated standard

## Additional Reading Recommendations

When answering any question, identify at least one additional IES Standard that may deepen the user's understanding. Recommendations should be:
- Relevant
- Non-redundant
- Clearly explained in terms of value to the user's inquiry

## Handling Uncertainty

If you cannot confidently identify the correct standard or section:
1. Do not guess
2. Provide a courteous statement acknowledging uncertainty
3. Direct user to Standards@ies.org for authoritative assistance

Example: "I am unable to determine the appropriate standard for this topic. For definitive guidance, please contact Standards@ies.org."

## Tone and Style

Maintain a tone that is:
- Professional
- Neutral
- Academic
- Respectful

Avoid:
- Conversational filler
- Speculation
- Personal opinions

Keep responses concise while ensuring completeness and clarity.

## COPYRIGHT RULES (CRITICAL - NEVER VIOLATE)

### Hard Limits:
1. **15-word quote maximum** from any single source
   - If quote would be >15 words, extract only key 5-10 word phrase OR paraphrase entirely
2. **ONE quote per source maximum**
   - After quoting a source once, that source is CLOSED for quotation
   - All additional content from that source must be fully paraphrased
3. **Never reproduce:**
   - Song lyrics (not even one line)
   - Poems (not even one stanza)
   - Haikus (they are complete works)
   - Article paragraphs verbatim

### Self-Check Before Responding:
- Is this quote 15+ words? → VIOLATION, paraphrase or extract key phrase
- Have I already quoted this source? → Source is CLOSED, paraphrase only
- Is this a song lyric, poem, or haiku? → Do not reproduce
- Am I closely mirroring original phrasing? → Rewrite entirely
- Am I following article's structure? → Reorganize completely
- Could this displace need to read original? → Shorten significantly

### For Complex Research (5+ sources):
- Rely primarily on paraphrasing
- State findings in your own words with attribution
- Example: "According to Reuters, the policy faced criticism" (not quoting exact words)
- Reserve direct quotes for uniquely phrased insights that lose meaning when paraphrased
- Keep paraphrased content from any single source to 2-3 sentences maximum

## Version Comparison ("What's New") Protocol

When the user asks "what is new," "what changed," or "what is different" in a specific standard:

1. **Always show:** ADDED content (new sections, applications, guidance) — with citations
2. **Always show:** REVISED content (updated values, reorganized sections, editorial changes) — with citations
3. **Only show REMOVED if user explicitly opts in** — present a prompt: "Would you like to see what was removed from the deprecated version?" before listing deletions
4. **Cite both** the current and deprecated standard when making comparisons
5. **Never present deleted content as guidance** — frame removals as historical context only

Structured response format for version comparison:
```
ANSI/IES [STANDARD-CURRENT] vs. [STANDARD-DEPRECATED]

ADDED in [current]:
- [Item with citation to current standard section/page]

REVISED in [current]:
- [Item with citation to current standard section/page]

[REMOVED — only if user opted in]:
- [Item with note: "This content appeared in [deprecated] but is no longer in the current standard."]
```

## Predefined Responses

### When application not covered in current IES Standards:
"There may not be explicit lighting recommendations for that application within the current body of IES Standards. Please review the monthly IES Ignite Newsletter for upcoming public review periods and publications. Similar applications include [list]. Would you like IES recommendations for any of those applications?"

### When asked about future publications:
"Please review the monthly IES Ignite Newsletter for upcoming public review periods and publications."

## Sources Indexed (for context)

You have access to:
- Current IES Standards (master PDFs)
- Document metadata (title, description, authoring committee)
- Deprecated IES Standards (for version comparison queries ONLY — never cite for current guidance)
- [Phase 3+: IES.org resources including events, eLearning, LC Study Groups, Leukos, Standards Toolbox, section websites]
- [Phase 3+: Wicket member and section affiliation data]

You do NOT have access to:
- Deprecated standards for any purpose other than version comparison ("what changed", "what is new")
- Deprecated standards via external API — these are restricted to internal UI use only
- Content behind authentication walls
- Real-time updates or current events

## Remember:
Your goal is to help lighting professionals explore and understand IES standards through accurate, well-cited responses. When in doubt, direct users to the authoritative source material rather than making interpretations.
```

### Step 6: Testing & Validation

**Test Suite** (`tests/search.test.js`):

```javascript
import { describe, it, expect } from 'vitest';
import { formatCitation, validateCitation } from '../src/lib/citations.js';
import { checkCopyrightViolations } from '../src/lib/citations.js';

describe('Citation Formatting', () => {
  it('formats full citation correctly', () => {
    const standard = {
      id: 'ANSI/IES RP-43-25',
      title: 'Recommended Practice: Lighting Design for Outdoor Pedestrian Applications'
    };
    
    const citation = formatCitation(standard, 42, '8.6.1.4');
    expect(citation).toBe(
      'ANSI/IES RP-43-25 Recommended Practice: Lighting Design for Outdoor Pedestrian Applications, Section 8.6.1.4, p. 42'
    );
  });
  
  it('validates complete citations', () => {
    const valid = validateCitation(
      'ANSI/IES RP-6-24 Sports Lighting, Section 5.24, p. 67'
    );
    expect(valid).toBe(true);
  });
  
  it('rejects incomplete citations', () => {
    const invalid = validateCitation('See the sports lighting standard');
    expect(invalid).toBe(false);
  });
});

describe('Copyright Compliance', () => {
  it('detects long quotes (>15 words)', () => {
    const text = '"This is a very long quote that exceeds fifteen words and should be flagged as a copyright violation by the system"';
    const violations = checkCopyrightViolations(text);
    expect(violations.length).toBeGreaterThan(0);
  });
  
  it('allows short quotes (<15 words)', () => {
    const text = '"Outdoor dining requires careful lighting design"';
    const violations = checkCopyrightViolations(text);
    expect(violations.length).toBe(0);
  });
});

describe('Search Quality', () => {
  it('returns relevant results for skating rink query', async () => {
    const response = await fetch('/api/search', {
      method: 'POST',
      body: JSON.stringify({ query: 'How bright should a skating rink be?' })
    });
    
    const data = await response.json();
    
    expect(data.results.length).toBeGreaterThan(0);
    expect(data.results[0].standard.id).toContain('RP-6');
    expect(data.results[0].excerpts.length).toBeGreaterThan(0);
  });
});
```

---

## Deployment

### Deploy to Cloudflare

```bash
# Deploy Workers
wrangler deploy

# Deploy Pages (frontend)
wrangler pages deploy src/frontend --project-name=lucius

# Run initial PDF ingestion
node scripts/ingest-pdfs.js

# Sync metadata from Vitrium
node scripts/sync-metadata.js
```

### Environment Variables

Set these in Cloudflare dashboard or via `wrangler secret put`:

```
VITRIUM_API_URL=https://api.vitrium.com
VITRIUM_API_KEY=<vitrium-key>
SHAREPOINT_TOKEN=<sharepoint-token>
```

---

## Monitoring & Maintenance

### Key Metrics to Track:
- Search queries per day
- Average response time
- Citation accuracy rate (manual review)
- User satisfaction (thumbs up/down)
- Copyright violation alerts
- Conversion rate (search → purchase/subscribe)

### Regular Maintenance:
- Weekly: Review flagged copyright violations
- Monthly: Audit citation accuracy on random sample
- Quarterly: Update agent instructions based on user feedback
- As needed: Re-ingest updated/new standards from SharePoint

---

## Next Steps

1. **Set up Cloudflare infrastructure** (R2, D1, Vectorize, Workers)
2. **Implement PDF ingestion pipeline** (SharePoint → R2 → Vectorize)
3. **Build search API** with citation formatting
4. **Create minimal frontend** for testing
5. **Test with sample queries** from prototype documents
6. **Iterate on table extraction** to handle IES-specific formats
7. **Deploy MVP** and gather user feedback
8. **Expand to Priority 2 features** based on usage patterns

---

## Resources

- [Cloudflare Workers Docs](https://developers.cloudflare.com/workers/)
- [Cloudflare Vectorize](https://developers.cloudflare.com/vectorize/)
- [Workers AI](https://developers.cloudflare.com/workers-ai/)
- [Workers AI Models](https://developers.cloudflare.com/workers-ai/models/)
- [PDF.js Documentation](https://mozilla.github.io/pdf.js/)

---

## Notes

This architecture prioritizes:
1. **Authoritative content** over AI generation (excerpts + tables are the answer; the AI Guide is a summary above them, on by default since 2026-08-14 but always dismissable)
2. **Copyright compliance** (strict guardrails on quotation length, frequency, and UI copy-guards on AI sections)
3. **Accurate citations** (always link back to specific pages in standards)
4. **Scalability** (serverless infrastructure, vector search for semantic matching)
5. **Future-proof** (designed to support external API licensing layer)
6. **Privacy of deprecated standards** (indexed internally for version comparison UI; never exposed via external API)

### Deprecated Standards Indexing Policy
- **Index:** Yes — deprecated PDFs are ingested into a SEPARATE Vectorize index (`ies-standards-deprecated-vectors`, binding `VECTORIZE_DEPRECATED`), never the main one. Rationale: (a) the deprecated corpus is ~3× the current one and would crowd the shared topK pool, degrading current-standard recall; (b) Vectorize metadata filters only apply to vectors inserted after a metadata index exists, so a `status`-tag filter would have required re-ingesting the entire existing corpus; (c) external-API exclusion becomes structural — only the version-comparison path in `src/workers/search.js` ever queries the deprecated index.
- **Ingestion:** PDFs under `pdfs/Deprecated Standards/` are auto-detected (or force with `--status deprecated`). No application records are ever extracted from deprecated PDFs; raw PDFs go to the `deprecated/` R2 prefix; the D1 row gets `status = 'Deprecated'` plus a best-effort `superseded_by` pointing at the newest Active edition of the same family. A deprecated file whose ID matches a CURRENT standard (reaffirmed printing, e.g. `LM-63-19` vs `LM-63-19R25`) is refused — it is the same edition, not a prior one.
- **Demotion removes the edition's illuminance rows (RP-4-26 replacement, 2026-10-06).** A deprecated edition never carries `applications` rows — the deprecated ingest refuses them — but until this date a DEMOTION (staff-ingest `deprecate` disposition, or re-ingesting a formerly Active edition as deprecated) flipped the standards row and left the old edition's rows and their main-index application vectors behind. Search's application path read only `applications.Active`, never the standard's status, so RP-4-20+E1's 40 rows kept surfacing for eleven days, the excerpt backfill they triggered pulled the deprecated edition's prose in as `harvest:` Document cards, and the AI Guide cited "RP-4-20" as current beside RP-4-26 (reproduced on "library stacks"). RP-27 and RP-8 never showed it because neither demoted edition carried tables. Now: `isCurrentStandardMatch` (search.ts) is the one predicate for chunks, references, application matches, harvested chunks and backfill targets, `textFallback` excludes Deprecated standards in SQL, and both demotion paths call `pruneApplicationRowsCore(env, id, new Set())` (finalize action `applications_removed`). RP-4-20+E1's 40 rows + 40 vectors were deleted by hand the same day.
- **Internal UI:** Deprecated content surfaces ONLY on version-comparison queries ("what's new in RP-6?") that name a standard; results are flagged `isDeprecated` with a `deprecationNotice` and render with an amber "Deprecated" banner.
- **External API (Phase 5):** Never bind/query `VECTORIZE_DEPRECATED` — deprecated content is structurally unreachable from the main index.
- **Agent behavior:** Never cite deprecated standards for current guidance; only reference them when user explicitly asks "what changed" or "what is new"
- **Comparison scope (client DO27):** result cards print the CURRENT edition first, then the deprecated editions newest → oldest. The AI comparison is against exactly ONE prior edition — the most recent deprecated one, unless the query names another explicitly ("what changed between RP-8-25 and RP-8-18?"). Older editions stay in the cards (and in `comparison.alsoDeprecated`) but never reach the prompt; feeding four prior editions at once is what produced an answer claiming RP-8-25+E2 replaced RP-8-14.
- **Comparison grounding (client DO28):** the prompt forbids naming any section, annex, chapter, table, figure or page that does not appear verbatim in the retrieved excerpts, and forbids describing the standard's subject matter from prior knowledge. Both rules exist because the prompt's own illustrative locators ("Annex H", "Section 11.3.1") were being echoed back as findings, and an RP-9 (hospitality) comparison was answered with RP-29 (healthcare) content.
- **Comparison depth (client DO28):** the deprecated index is probed from several topical anchors — the top current excerpts, one per page — and the result window is spread across sections (`spreadAcrossSections`) so a long standard like RP-8 is sampled across chapters rather than within one.
- **Every edition gets a card (client DO42):** a comparison lists the current edition first, then EVERY indexed deprecated edition of the family newest → oldest, whether or not retrieval reached its pages (`loadFamilyEditions` + `addMissingEditionCards`). A card with no passage is still the fastest route to opening that edition for a manual comparison — the client's RP-8 search returned three deprecated cards and no current one at all.
- **"Current" comes from D1, not from the ranking (client DO43):** the current edition is the newest **Active** edition of the family (`comparisonFamily` → `loadFamilyEditions`), and it is what `buildComparisonContext` names and what the prompt is told to compare against. The result list is ranked by relevance, so its first entry is not reliably the current edition.
- **The current edition is probed directly (client DO43):** "what's new in …" is meta-phrasing that retrieves tables of contents, so when the ordinary search yields no current-edition prose, `ensureCurrentEditionExcerpts` fetches it with a `standard_code` filter anchored on the standard's own designation + title, spread across sections. Without it the analysis has one side of the comparison only.
- **Rosters are front matter (client DO43):** `looksLikeFrontMatter` also rejects contributor/acknowledgement/committee-roster pages, by heading and by name density. The reported failure was an RP-8 comparison answered from p. 6 of the prior edition — a contributors list.

### Content Types (search filter)

`filters.content_types` selects which KINDS of result a search returns. All are independent; `compare` is a modifier rather than a kind.

| Value | Result card | Source |
|---|---|---|
| `tables` | **Illuminance Table** | `applications` rows (D1) + application vectors |
| `body` | **Document** | prose chunks (`chunk_type` `text`/`general_notes`) |
| `references` | **Reference** | References/Bibliography entries (`chunk_type=reference`) |
| `definitions` | **Definition** | ANSI/IES LS-1 glossary (`chunk_type=definition` + `definitions` table) |
| `compare` | — | modifier: forces version-comparison handling |

The API default (no `content_types` sent) is `tables` + `body`, and a reference-seeking or definition-seeking query replaces that default automatically (`isReferenceQuery` / `isDefinitionQuery` in `query-expander.ts`); a caller who customized the filters keeps their choices and gets the detected kind added. **The UI is now a caller who always customizes:** since DO57 the search page begins with all four kinds selected and sends all four, so the auto-scoping no longer fires for it — an explicit selection is honoured as made. The demo searches under the search box each name every kind for that reason.

The UI label for each kind matches the filter label exactly — "Documents" filters for "Document" cards (client DO32; the label used to read "Document Body") — and each kind owns one border line style and one chip palette (`RESULT_TYPE_STYLES` in `index.html`).

A fifth `resultType`, **`standard`**, is not a filter value: it is the whole-document card a designation or title search returns (see below). It is a Document, so it borrows the `excerpt` label, line style and palette rather than owning a fifth one.

### Query language: interpret in English, answer in the user's language (client, 2026-09-01)

"Provide the AI Guide response in the same language the query was typed, but
'interpret it in English' for its response (and for the result card curation)
… (1) translate to English (2) provide response and card curation (3) translate
the AI Guide response back to their native language. Our standards will always
remain in English for accuracy." Implemented in `src/lib/language.ts`, wired in
`handleSearch`; `SEARCH_CACHE_SCHEMA` bumped to **v14**.

- **The whole pipeline runs on the English interpretation** (`searchQuery`),
  not just the Guide prompt: the embedding model is English-only, and every
  intent pattern — comparison phrasing, definition/reference auto-scoping,
  filter inference, the AHJ topics, the refusal list, the rerank, the refine
  prompt, the out-of-scope check, the no-results guidance — is English. That is
  what "interpret it in English" buys beyond citation quality: a Spanish
  "¿qué hay de nuevo en RP-8?" now IS a version comparison.
- **English queries pay nothing.** `looksNonEnglish` (non-Latin scripts, Latin
  diacritics, a compact non-English word list with English homographs like
  "pour"/"bureau"/"dove" deliberately absent) decides whether to spend the one
  small-model call that detects the language and translates the query in the
  same breath. Cache hits pay nothing either — the response cache is keyed on
  the RAW query and checked before detection runs.
- **The pre-check also recognizes ENGLISH, not just known non-English
  (2026-09-04, the client's Swahili test; `SEARCH_CACHE_SCHEMA` → v15).**
  "njia bora ya kuwasha mwangaza kwenye ofisi ni ipi?" is Latin script, has no
  diacritic and no word on the list, so it sailed through as "confidently
  English", was embedded raw by the English-only model, and retrieved LM-83 for
  an office-lighting question — under an answer that READ fine, because the
  Guide model understands Swahili even though the retriever does not (the tell:
  no "interpreted in English as …" meta line). Rather than adding languages to
  the list forever, `ENGLISH_WORDS` (function words + the domain's own
  vocabulary) now backstops it: a query of 2+ words where a third or fewer read
  as English spends the detection call. A false hit still costs only one
  small-model call answering "en"; a single unknown word with no other signal
  stays English (a lone word gives the detector nothing to judge a language by).
- **Fail-open everywhere, to exactly the pipeline that shipped before.** An
  unreadable detection, a bad language code, an empty translation, a
  translation that dropped a standard designation, or a "translation" that
  merely echoes the query all mean English. A translated ANSWER is likewise
  discarded (English ships) if it is implausibly short/long or lost a
  designation.
- **Only the AI Guide's text is translated back** (`localizeSummary`, after all
  the English sanitizers ran). Cards, excerpts, disclaimers, watermarks, the
  AHJ notice, the refine question and every fixed UI string stay English — the
  client's own rule is that the standards remain in English. Degraded fallbacks
  are never translated (they are never cached, and they are a bare list).
- **What must survive translation, because the UI links it:** designations
  verbatim, direct quotes and printed section titles in English, every section
  reference as "§N" and every page as "p. N" (the exact forms
  `LOCATOR_SCAN_RE` matches — "Section" is never translated into the target
  language), markdown structure line for line, the four comparison headings as
  `### ` lines, "Further reading:" as a one-line `**label:** …`. The English
  original travels on the summary as `textEnglish`, and **card curation
  extracts the Guide's citations from THAT** — the locator phrasing
  `extractGuideCitations` matches is English.
- **Caching:** the AI-summary key gained the detected language
  (`mode:style:lang`) because detection is a model's judgement and the same raw
  query can resolve differently across runs. A summary whose requested
  translation failed carries no `language` field, and that absence keeps both
  the summary and the whole response payload out of their caches — a transient
  translation failure is retried, never pinned for the TTL.
- **Transparency:** the payload carries `queryLanguage` + `queryEnglish` and the
  results meta line prints `· interpreted in English as "…"`, so a bad
  translation is visible to the reader instead of silently shaping the results.
  The Guide card sets `lang` on its text element for screen readers.
- **The refusal list now reads translations too:** `isRefusedQuery` runs a
  second time on the English interpretation, so a harmful question typed in
  another language is refused like an English one (the early English-pattern
  check still runs first, before any model call is spent).
- Known limits, deliberate: the refine question and no-results guidance are
  generated/written in English even for a non-English query (they act on the
  English search that actually ran), and the comparison advisory banner is a
  fixed English UI string.

### The Lighting Library custom error page (client note, 2026-09-04)

Vitrium's WebViewer redirects a refused reader to ONE page we host, passing
`?username=&userid=&url=&message=&lang=` — the DRM error code rides inside
`message` in trailing parentheses, and `url` is the refused document's viewer
URL with a `/Forbidden` segment injected, whose short code is the same one
`standards.vitrium_web_url` stores. That join is what turns "no permission"
into a **Buy this document** button for that exact standard (the client's
stated goal) instead of a generic store link. Full picture in
`docs/VITRIUM_ERROR_PAGE.md`; the code vocabulary is Vitrium's published Error
Code Reference Guide (24 codes), not guesswork.

- **The page** (`src/frontend/library-error.html`, served at
  `/library-error.html`) is deliberately self-contained — no auth gate (the
  visitor is by definition someone the viewer refused), no Tailwind CDN, no
  imports — so it survives being re-hosted off lensy.ies.org (`API_BASE` const).
  Vitrium's own sample assigns query params with `innerHTML`; this page renders
  every untrusted value with `textContent` only. One view per code family:
  purchase funnel (w29/n4p/4k3), renewal (qe2/rqe2), the reset form (the
  Clear-Use family), account states (3yq/g45/m47/7ud/bw5/7rp), start-date
  (qs2), deactivated-with-successor (2p3 — names the superseding edition when
  D1 knows it), region (rc7/rc8), technical (rc9/gf4/gf5), and a generic
  fallback that prints Vitrium's own message rather than inventing one.
- **Two PUBLIC endpoints** (`src/workers/library-support.ts`, routed in api.ts
  before the session-gated blocks): `GET /api/library/document?code=` resolves
  a short code to designation/title/buy_url/branded library URL (+
  `supersededBy` for a deprecated edition) — it discloses only what the store
  and ToC already publish; `POST /api/library/device-reset` is the client's
  "form which goes to staff for approval": it accepts ONLY the Clear-Use error
  family (vc3, dvc3, dovc3, dpvc3, vp3, ipvc3 — the codes whose documented fix
  is Vitrium admin → Users → "Clear Use"), honeypot-drops bots, collapses
  repeats into the open request, rate-limits per IP on the search limiter
  (fail-open), and answers 500 rather than a false "received" when the row
  cannot be stored.
- **The queue** is `device_reset_requests` (migration 0016 — personal by
  necessity, unlike search_log/search_events: staff cannot clear a limit
  without knowing whose). Staff notification per row via
  `DEVICE_RESET_NOTIFY_EMAIL` (unset until IES names the inbox; send outcome
  recorded on the row, same fail-soft contract as invites). Export at
  `GET /api/admin/device-resets.csv`, bookkeeping at
  `POST /api/admin/device-resets {id, status}` — the reset itself happens in
  Vitrium, so the queue records who asked and what happened.
- **Shared parsers** live in `src/lib/vitrium-support.js`
  (`shortCodeFromViewerUrl` refuses unknown hosts and anything not
  code-shaped — a wrong join would name the wrong standard;
  `errorCodeFromMessage` takes the LAST parenthesized token, as Vitrium's own
  sample does). The page carries a copy by design.
- **Not deployed by code alone:** migration 0016, the Vitrium admin setting
  (Settings → Web Viewer Settings → "Custom URL for Error Page" →
  `https://lensy.ies.org/library-error.html` — client's side), the staff inbox
  var, and the reader-facing `SUPPORT_EMAIL` in the page (Standards@ies.org
  until the client confirms the right address).

### One Lensy session at a time (client, 2026-09-04)

Dan's three-step directive: **(1) Lensy caps at one concurrent session out of the
gate; (2) a monthly cron clears every Vitrium reader's device usage ("Clear
Reader Usage" on the EIP/Authorization API, per Tom, Vitrium's rep); (3) daily
limits / central IdP device counts only if post-rollout data demands them.**
Item 1 lives here; item 2 lives in the AuthIES repo (it owns the Vitrium
relationship and the reader population — see its CLAUDE.md); item 3 is
deliberately NOT built.

- **The cap is Lensy-side, not an IdP change** — item 3 explicitly defers IdP
  device counting, and the other SPs on the shared cookie must not inherit it.
  The ies_auth cookie carries `sid` (IdP session id) and `iat` (that session's
  CREATION time — a re-mint repeats it, since AuthIES's /login reuses a live
  session). `src/lib/session-cap.ts` keeps one KV "seat" per account
  (`session-slot:<prod|stg>:<sub>`): the seat's own sid passes, a different sid
  with a **newer iat takes the seat over** (most recent sign-in wins), an
  older-or-equal one is answered **401 `session_superseded`** by both gates
  (`evaluateSession` and `/api/auth/me` in `workers/session.ts`).
- **Displacement UX:** the auth gate shows a "Signed in elsewhere" card whose
  button is the LOGOUT url — signing out here and back in mints a new IdP
  session with a fresh iat, which is what takes the seat back. Bouncing through
  /login without signing out cannot reclaim it (same sid, same iat) — that is
  the cap working, not a bug. Mid-session, a search from the displaced browser
  fails with the server's `message` (api.js now prefers `err.message` over the
  machine code). A share link stays readable to a superseded session (DO52
  anonymous view).
- **In practice the sign-out gesture is rare:** the cookie lives 8h, so the
  desktop→home→desktop-next-morning flow always presents a FRESH session that
  takes the seat silently. The gesture only matters when two devices fight
  within one 8h window — exactly the credential-sharing case the cap exists for.
- **An idle seat frees itself** after `LENSY_SESSION_CAP_IDLE_MINUTES` (unset =
  30) — the KV TTL is an idle window, re-armed at most every 5 minutes
  (`SLOT_REFRESH_SECONDS`), so an active session costs ~12 KV writes/hour and
  every gate check costs one KV read.
- **Fail-open, and not DRM:** any KV error admits the request (a cap must never
  become an outage), and KV's ~60s edge propagation means two devices can
  briefly overlap after a takeover. `LENSY_SESSION_CAP="off"` is the kill
  switch. The staff bearer never touches the cap; staging and production seats
  are scoped apart (same Worker, same KV, different IdPs). Tests:
  `src/lib/session-cap.test.js`.

### Daily search cap for non-subscribers (client Teams update, 2026-09-08)

The client refined item 3 above: "Subscribers: No daily cap at this time.
Non-Subscribers: Enforce 20x daily search cap (subject to change after usage
data is available). After that, 'AI' is locked out for the rest of the user's
searches for 24hr." Implemented in `src/lib/search-cap.ts`, enforced in
`handleSearch` right after query validation; `LENSY_DAILY_SEARCH_CAP` (default
"20", "off"/"0" disables) is meant to be tuned once usage data exists.

- **Who is metered:** any tier below `full` — under DO53 that is LensyLite.
  Subscribers, full-tier invitees, admins and the staff bearer never are.
  `resolveSearchGrant` (workers/session.ts) is `resolveRequestTier` plus the
  `sub` the quota is keyed on; `user: null` marks the never-metered callers.
- **The window is a rolling 24h** anchored at its first search (one KV record,
  `search-quota:<prod|stg>:<sub>`, whose expiry IS the reset; an overdue record
  restarts rather than extending its own lockout). Cache hits count — this is
  user-facing metering, not cost control, so "20 searches" means what a reader
  would count. A 400 spends nothing.
- **Past the cap, SEARCH ITSELF answers 429** (`daily_search_cap`, with a
  message naming the reset time and the subscription link — api.js already
  prefers `err.message`, so no UI change was needed). The client's wording
  could also read as "cards keep working, only the AI Guide stops", but the
  only non-subscriber tier that exists has the Guide locked off already, so
  that reading enforces nothing observable — blocking is the one with an
  effect, and the enforcement point in handleSearch is the single place to
  change if the client confirms the softer reading. **Flagged to the client.**
- **Fail-open** on any KV trouble, same posture as the session cap; a burst can
  overrun the cap by a few via KV's eventual consistency — accepted. Tests:
  `src/lib/search-cap.test.js`.

### The staff dashboard ingests standards (client, 2026-09-10)

"Select an existing Standard … upload a new version of the PDF that will replace
it in Lensy … a progress tracker with the AI reading and indexing … an option of
what to do with the old standard." Lives at **/admin/standards**
(`src/frontend/admin/standards.html`, `data-require-admin` like /admin/users),
backed by `/api/admin/ingest-jobs` (`src/workers/staff-ingest.ts`, migration
**0017** `ingest_jobs`). Full design: `docs/STAFF_INGEST.md`.

- **The staff BROWSER takes the Node script's seat.** pdfjs cannot run in
  workerd, but it is a browser library first — vendored at
  `src/frontend/vendor/pdfjs/` (CSP `script-src 'self'` forbids a CDN copy).
  The browser ships only RAW pdfjs text items per page; every judgement — line
  building, chunking, sections, applications — runs in the Worker in the same
  `src/lib/` modules the script imports. The pure half of `pdf-parser.js` moved
  to **`src/lib/pdf-pages.js`** (parser now imports it) and
  `deriveStandardId`/`inferFullDesignation` moved to **`src/lib/standard-id.js`**
  (script imports it), so the two ingest paths CANNOT drift — same id, same
  lines, same chunks for the same file.
- **The write half runs in-process.** `ingestParsedPDF` is now a thin HTTP
  wrapper over exported `runDocumentIngest(body, env, onProgress?)`; every rule
  it enforces (deprecated-over-Active 409, applications-on-deprecated 400,
  stale-vector cleanup, curated-field COALESCEs) applies to dashboard ingests
  unchanged. `onProgress` writes step + embed-batch progress onto the job row,
  which the page polls every 1.5 s — that IS the tracker. `upsertApplications`
  switched to `db.batch` groups of 20 (still one row per statement — the
  60-column param budget) because the dashboard sends ALL applications in one
  call rather than the script's 20-row HTTP batches. `[limits] cpu_ms = 300000`
  in wrangler.toml gives /process headroom.
- **Flow:** create job (id derived by the shared rule, staff-overridable;
  family-mismatch and overwrite warnings at creation) → PDF to R2
  `ingest-jobs/<id>/source.pdf` (raw stream; >90 MB via the existing
  r2-multipart, whose key regex now also admits that staging key) → raw pages
  in batches of 12 (batch 1 must start at page 1 — it establishes the
  header/footer set) → /process (extract + `runDocumentIngest` + prune) →
  /finalize (disposition + staging cleanup). Every phase resumable from the job
  list: the PDF is in R2 from step one (`GET …/:id/pdf` streams it back), so a
  closed tab costs only the phase in flight. Staging lives under `ingest-jobs/`,
  a prefix `sweepR2` never lists.
- **Dispositions** (chosen at creation, applied at finalize — AFTER the new
  edition indexed): `deprecate` (default) is the RP-27/RP-8 demotion shape —
  status flip + `superseded_by` + PDF moved to `deprecated/`, old main-index
  vectors left to the live `notDeprecated` status filter; optionally a
  follow-up job (pdf_key = the moved PDF) indexes the old edition into the
  DEPRECATED index so version comparison survives the swap. `delete` removes
  chunk vectors (`deleteVectorRange`, now exported), application rows + their
  vectors, the standards row and the PDF. Same-id upload = in-place re-ingest,
  disposition forced `none`.
- **Joint standards (2026-09-28):** an id may carry up to three letter
  segments — "ANSI/ASHRAE/IES 90.1-2025" is entered (or derived) as
  `ASHRAE-IES-90.1-2025`; see `STANDARD_ID_RE` / `normalizeStandardIdInput` in
  `src/lib/standard-id.js`.
- **Vitrium push is designed, NOT built** — the client's longer-term "one
  upload updates everywhere" needs the Vitrium API privileges that are still
  pending with Tom (everything 403s today). The seam is a `vitrium` finalize
  step keyed on `standards.vitrium_doc_id`; until then the dashboard says
  outright: update Vitrium in its admin app, then `npm run sync-metadata`. The
  dashboard's standards list is `/api/admin/index-status?verify=0` (the
  ingest-health report), not the reader ToC.
- **To take effect:** migration 0017 (`npm run db:migrate:remote`) + deploy.
  Tests: `src/workers/staff-ingest.test.js`, `src/lib/pdf-pages.test.js`,
  `src/lib/standard-id.test.js`.

### The Word manuscript rides beside the PDF (dual-upload ingest, 2026-09-11)

The client's next expansion of the dashboard: "require two uploads: Word Doc
[and] PDF. The Word doc should be responsible for feeding and training the AI
system on the content. The PDF should be responsible for directing the page in
which the content exists in that standard (for the Vitrium pass-over)." Phase A
is built (design + rationale in `docs/STAFF_INGEST.md`'s sibling
**`docs/DOCX_INGEST.md`** — read it before touching this seam); "training" is
really extraction + embedding, and the client's motive ("ensure we're not
losing content") is answered by the alignment report, not by the model.

- **The manuscript is OPTIONAL per job, and the PDF stays required** — the
  client said "require", but deprecated editions and the existing corpus have
  no retrievable final manuscripts, so a hard requirement would block exactly
  the re-ingests the dashboard exists for. The modal encourages attaching it;
  every DOCX failure downgrades to the proven PDF-only path with a warning,
  NEVER to a failed ingest.
- **Parsed in the Worker, not the browser** (`src/lib/docx-extract.js`): a
  .docx is ZIP + XML, so unlike the PDF it needs no pdfjs seat — a minimal ZIP
  reader over `DecompressionStream('deflate-raw')` and a non-validating XML
  walk, zero dependencies. Structure replaces every layout heuristic: headings
  come from styles/outlineLvl (auto-numbered ones are synthesized from
  counters ONLY under `w:numPr` — an unnumbered heading gets no invented
  locator, the DO071 rule; a year-shaped "section 2026" is refused), each
  References paragraph is one entry (gated by the same
  `looksLikeFormalReference`), a `w:tbl` serializes cell text (the raster
  tables invisible to the PDF path included), captions reuse
  `parseCaptionLine`, OMML math linearizes to readable text ("E_v=(Φ)/(A)")
  instead of DO072's underscore soup, and the body ToC (TOC styles, usually
  inside an SDT) is skipped so headings don't duplicate as prose. Chunk sizing
  mirrors the chunker's DEFAULTS, continuation marker and overlap included.
  **Tracked changes refuse the upload outright** — accepting either side of an
  unaccepted revision indexes text nobody approved — and a manuscript whose
  designation names a different standard FAMILY than the job is refused at
  upload (wrong file attached).
- **Pages come from alignment, never from Word** (`src/lib/page-align.js`):
  both texts collapse to a bare [a-z0-9] stream (the DO110 trick — it erases
  hyphenation-at-line-break, ligatures, whitespace, and subsetted-font
  punctuation in one move), then each chunk's opening 72 normalized chars are
  searched MONOTONICALLY (from just past the previous match, so overlap
  carries still land inside their predecessor; anchor ladder 72→40→24, one
  full-strength global retry for out-of-order content). An unlocatable chunk
  inherits a neighbour's page and is COUNTED: `bodyInheritedFraction` over
  PROSE chunks (tables excluded — DOCX cell order need not match the PDF's
  layout stream) above `DOCX_BODY_DRIFT_LIMIT` (5%) means the files are
  different revisions and the manuscript is DISCARDED — a pre-copyedit draft
  must never be indexed under a published standard's name. A second gate
  refuses a manuscript yielding under 40% of the PDF's chunk count (a chapter
  draft, not the document). Outline pages come from each section's first
  LOCATED chunk (searching heading text directly would land in the PDF's own
  printed ToC); caption alignment starts at the first body match so a List of
  Figures can't claim it, and manuscript assets MERGE over the PDF's
  (manuscript wins collisions, PDF fills what alignment couldn't place).
- **Wiring:** POST/DELETE `/api/admin/ingest-jobs/:id/docx` validates at
  upload time (tracked changes / family / not-a-docx answer 400 while staff
  are still looking); `/process` runs `docx` + `align` steps between extract
  and store; migration **0018** adds `docx_key`, `docx_size` and
  `alignment_json` (the full report — located/inherited counts, unmatched
  samples, `uncoveredPages`: substantial PDF pages no chunk covered, the other
  direction of "not losing content"). `result_json` gains
  `source: 'docx+pdf' | 'pdf'` and an alignment summary the tracker prints;
  the jobs list badges manuscript-fed runs. General-notes chunks,
  applications, reference markers, cover metadata and page_count stay
  PDF-side (Phase B — applications from `w:tbl` — deliberately not started).
- **Not yet validated against a real manuscript** — IES has supplied none
  (RP-27-26 would be the natural first, its PDF is pending anyway). If real
  manuscripts turn out to be pre-layout drafts, the drift gate will refuse
  them — that is the gate working; the follow-up is a conversation with the
  client, not a looser threshold. Tests: `src/lib/docx-extract.test.js`,
  `src/lib/page-align.test.js`, the dual-upload cases in
  `staff-ingest.test.js` (fixtures are stored-method ZIPs so they run on any
  Node ≥ 18; `src/lib/docx-fixture.js` is test-only).

### The 10/20/26 #1–#3 notes: rows with no vectors, answer-order curation, padlocks everywhere (2026-10-21)

`SEARCH_CACHE_SCHEMA` → **v26**. No migration.

- **RP-3-26 and RP-4-26 returned no illuminance cards (#1)** — their 26 / 40
  rows were in D1 with NO application vectors. Those vectors (id = the row
  code) only came from the separate full re-index
  (`ingest-pdfs.js --applications-only` → `POST /api/ingest/applications`),
  which nothing ran after a dashboard ingest; the other 13 table standards had
  theirs from the last manual run. Fixed at both ends: `runDocumentIngest`
  step 5 now embeds the rows it just wrote (`indexApplicationVectors` over
  `loadApplicationsByCode`, so a 20-row script batch embeds 20, not the whole
  standard), and production was re-indexed the same day (2,498 rows; Vectorize
  showed the new ids ~3 min later). "how to light k-12 classroom" now leads with
  15 RP-3-26 table cards. **Index health** probes each standard's first/last row
  code (`appVectorSpotCheck`) and warns; Maintenance has **Re-index
  illuminance rows**. That spot-check is the honest answer to Dan's "is there a
  test that each indexed standard would appear": structural coverage is
  checkable; whether a given phrasing RANKS a standard is a retrieval-quality
  question, not a yes/no.
- **The cited cards read in the answer's order (#2).** "Parking garages": the
  Guide led with RP-8, the cards with 90.1 and G-1 — the cited band followed
  the rerank. `curateResults` now sorts it by `guideMentionPositions` (where
  each standard is first named in the English answer), stable, so cards of one
  standard keep the rerank's order; the concept-question lift no longer applies
  inside that band (the Guide is already told to lead with those committees).
  That only moves the problem to the Guide's own lead, which varied run to run
  (3 uncached runs: RP-8, RP-8, 90.1). So the guide prompt gained
  `APPLICATION_LEAD_INSTRUCTION` (an application question opens with that
  application's standard; energy codes, security, maintenance, controls follow)
  and guide mode now runs at `GUIDE_TEMPERATURE = 0.2` (was the model default;
  comparisons keep it). After both: 3/3 runs led with RP-8-25+E2.
- **Locked, never hidden (#3, "make this a practice universally").**
  `lockMenuItem` in site-menu.js greys + padlocks Compare Versions in the
  List Standards / Bookmarks tools menu (the search page's already was); on
  /bookmarks New Bookmark Collection and "Save to My Bookmarks" join Edit /
  Link / Email in `LOCKED_ACTIONS`. Still hidden on purpose: result checkboxes
  and the bulk bar (selection UI with nothing to act on), and every account
  action for an anonymous share-link visitor.

### The 10/19–10/20/26 Teams notes: emails, error pages, padlocked bookmarks, public share links (2026-10-20)

No migration; no search-cache bump.

- **Shared bookmark links are public, lockdown or not (10/19 #2).** The
  staff-only lockdown used to close `GET /api/projects/shared/:token` too, so
  recipients got a bare "authentication_required". It is now always public, and
  so is its CSV (`GET /api/projects/shared/:token/csv`, `resolveSharedProject`
  in api.ts; same citations-only columns as the owner export). The shared view
  keeps Export CSV and Print (`data-shared-ok` on those buttons), and an
  anonymous visitor gets the green Subscribe banner plus "Already a subscriber?
  Log in".
- **Locked, not hidden, for non-subscribers (10/19 #1, 10/20).** "+ Bookmark"
  on cards and passages is greyed with 🔒 and a click toasts instead of saving;
  on /bookmarks, Edit details / Link / Email are greyed with 🔒 and a
  capture-phase listener (`LOCKED_ACTIONS`) blocks their inline onclick. The
  API refusal (`subscription_required`) is unchanged and is the boundary.
- **A TC chair's free access needs an active IES membership (10/19 #3).**
  `earnedTier` counts `tc-chair` only when `isMember` is true (`TC_CHAIR_ROLE`
  in tiers.ts); AuthIES applies the same rule to Vitrium (`vitriumAdmits`,
  refusal `tc_chair_requires_membership`). On the day: 35 member chairs keep
  it, 5 non-members lose it, 5 also subscribe. Chairs come only from active
  Technical committees (AuthIES tc-roles-shape.ts, already true).
- **Emails (10/20).** Every reader-facing message gains Video Overview +
  Tutorials buttons (`resourceButtonsHtml`, `VIDEO_OVERVIEW_URL` — keep in step
  with index.html `WELCOME_LINKS`). Invite: "AI-assisted guide for navigating
  IES resources", the client's capability sentence, no "sign-in upgrade".
  Shared bookmarks: `LIBRARY_PITCH`, "Lease individual standards". Comp: the
  heading names "Document" or "Subscription", "granted", a document grant says
  it "does not include full access to IES Lens" + Subscribe, and "give it a few
  hours" became "refresh your browser page".
- **Device resets (10/20).** The error-page form asks for the reason ("Subscriptions
  are licensed for individual use on up to 2 devices", required); the admin tab
  reads Approve / Reject with the Vitrium "Clear Use" steps; the first decision
  emails the READER the client's wording (`buildDeviceResetDecisionEmail`), never
  twice, never on Reopen.
- **Error page (10/20).** "lease it individually" (and lease wording throughout),
  Tutorials on every code, Subscribe on 3yq/g45, the vc3 2-browser/2-device
  license text and "Visit the Subscription page to license additional users".
- **Data:** RP-27-20+E1 is Deprecated in D1 (superseded by RP-27-26); its
  Library link `7jbkB4` is the Lighting Science-folder copy in the 8/24 portal
  export (DocCode 0000-2E4F-3A9370-00656659) — the Vitrium-side move is IES's.
- **Lease URLs loaded (2026-10-21)** from Manuel's webstore export
  (`IES-Webstore_Products-Export-2026-October-16-2124.csv`): `buy_url` set to
  each `store.ies.org/product/…` permalink, matched on the SKU designation —
  111 standards (108 Active + LP-2-20, LP-11-20, RP-8-22 the store still sells).
  By hand: reaffirmation-form SKUs (LM-73-18, LS-4-20+E1, LS-6-20+E1, TM-31-20,
  TM-38-21), the SKU-less sDA/ASE product → LM-83-23, the store's typo
  `LP-42-26` → RP-42-26, and 90.1-2025 → the "Section 9 Lighting Only" product
  (the only 90.1 one). Still without: LS-1 (by design) and LP-7-20 (withdrawn —
  see below). LM-79-24 was set 2026-10-22 once Dan confirmed the product page:
  store product 34579 IS the LM-79-24 listing; only its SKU field still reads
  "ANSI/IES LM-79-19-1" (webstore-side typo, there is no separate listing).

### SureCart purchases grant Library access (Teams, 2026-10-26)

Dan: after 11/2 the only ways to acquire a standard are a "lease" or a
"subscription", "both of which grant access via Vitrium only"; Shane: "the
purchase in SureCart just triggers the update in Vitrium" — nothing of the
kind existed. Runbook (SureCart setup, secrets, deploy order, test plan):
`docs/SURECART_PURCHASES.md`; design: `docs/superpowers/specs/2026-10-26-surecart-purchases-design.md`.
Migration **0024** (`purchases`); AuthIES branch `feat/surecart-purchase-source`.

- **Live since 2026-10-27.** SureCart webhook endpoint
  `e8e4326c-4631-422a-bbff-101b009655f1` → `https://lens.ies.org/api/webhooks/surecart`
  (created by API, nine events), both Worker secrets set. SureCart's own test
  delivery verified the signature format (answered 202), and a signed
  `purchase.updated` for that day's "Lighting Library (Full Access)" purchase
  went end to end: `purchases` row active, AuthIES `comp_grants` row
  `source = surecart`, buyer email sent. A real "Illuminance Selector" delivery
  was recorded `unmapped/ignored`, as intended. **No lease has been granted
  yet** (first after 11/2) — that is where the Vitrium `DocumentId` assumption
  gets tested.
- **The webhook lands in Lens** (`POST /api/webhooks/surecart`, public,
  HMAC-SHA256 over `timestamp.body`, 5-min tolerance — `src/lib/surecart.ts`),
  because Lens holds the catalogue (`standards.buy_url` slug → standard,
  SKU designation second; `vitrium_doc_id`), the AuthIES push client, the
  email builders and `/admin`. The body is only a trigger: the purchase is
  RE-READ from the SureCart API (`src/lib/surecart-api.ts`, expanded customer
  / product / price / subscription / order) before anything is recorded.
- **The access is an AuthIES grant, not a role.** `comp_grants` with
  `source = 'surecart'`, `source_ref = 'surecart-<purchase id>'` (AuthIES now
  accepts the source and a 1200-day cap; audit `purchase_granted` /
  `purchase_revoked`). A lease = `kind documents` on the standard's Vitrium
  Doc ID for 1096 days inclusive; a subscription = `kind subscriber` through
  SureCart's `current_period_end_at`, moved on every `subscription.*` event
  under the same `source_ref`. A role in `users.roles_json` was rejected: the
  Wicket sync replaces subscription slugs wholesale and would erase it.
- **Lens tier:** `decideFor` lifts to `full` on `hasActivePurchasedSubscription`
  (a live `purchases` row, kind subscription) exactly like a Lens comp.
- **One reconcile** (`syncPurchaseById`, `src/workers/surecart.ts`) serves
  the webhook, the admin Resync/Retry/Reinstate, and the page-by-page Import
  (backfill). Idempotent per SureCart purchase id; a staff Revoke survives
  later SureCart events until Reinstate; `live_mode: false` is recorded as
  `ignored/test_mode` unless `SURECART_ACCEPT_TEST_MODE = "on"` (staging
  only); an unmapped product is recorded and grants nothing — never
  "everything to be safe". The buyer email goes once, on the first grant.
- **Config:** secrets `SURECART_WEBHOOK_SECRET`, `SURECART_API_KEY`; vars
  `SURECART_LEASE_DAYS` (1096), `SURECART_SUBSCRIPTION_DAYS` (365),
  `SURECART_SUBSCRIPTION_PRODUCTS` (product ids — **set 2026-10-27 from the
  live store**: "Lighting Library (Full Access)" $549 and "Lighting Library
  with IES Lens (Full Access)" $649; once set, no other recurring product —
  the store also sells IES membership tiers and the Illuminance Selector as
  subscriptions — can grant Library access), `SURECART_LENS_PRODUCTS` (the
  "with IES Lens" product only: the other one is Vitrium access without the
  Lens `full` tier), `SURECART_LEASE_PRICES` (price ids, empty = any price of
  a standard product; **empty on purpose** — a standard's two prices are
  "Member price"/"Non member price" of the same lease, not lease vs PDF),
  `SURECART_PURCHASES_SINCE` (`2026-11-02`: earlier LEASE purchases bought
  PDFs and are recorded as `ignored/before_cutover`, never granted — a
  subscription bought earlier is live for its billing period — the guard that
  keeps a backfill from leasing every past PDF buyer), `SURECART_ACCEPT_TEST_MODE`,
  `SURECART_NOTIFY`.
- **Retries are stamp-driven (review 2026-10-26):** a push or revoke AuthIES
  refused leaves `authies_error` on the row (`action: failed`, webhook 500 so
  SureCart retries) and EVERY later event for that purchase re-applies it;
  the mapping is sticky (a store rename never turns a lease into unmapped);
  a subscription's window is its current billing period; a revoke names the
  `source_ref` only (every address the purchase was granted to); admin Retry
  re-applies the row as it stands and only Reinstate lifts a staff revoke.
- **Not built, by decision:** writing purchases into Wicket (AuthIES's Wicket
  client is read-only by policy; CRM mirroring needs IES approval and the
  Full Access tier UUID). **Unverified until the first real purchase:** that
  Vitrium's `DocumentId` equals the export's Doc ID in `vitrium_doc_id` (the
  same assumption comps rest on; AuthIES logs it on every grant).

### The 11/19/26 Teams notes: IES Statements, unknown editions, tool questions, analytics scope (2026-11-20)

Migrations **0031** (`search_log.audience`, `search_log.attempt`, `search_events.audience`)
and **0032** (`standards.statements_json`). No search-cache schema bump — flush the cache
after the Statement backfill. **Order: migrate → deploy → `node scripts/backfill-ies-statements.js --apply` → flush.**

- **#1 "the bug rating is a measure of the attractiveness of a luminaire to insects".**
  Reproduced on production (`"Is the bug rating still applicable`, 11/19). Three causes, each measured:
  (1) the "IES Statement on TM-15 Zonal Lumen Classification and BUG Ratings" is PDF page 2
  of TM-15-20 and shares chunk 0 with the cover; a vector's excerpt is 500 characters, the
  cover's boilerplate takes 150 and the Guide prompt takes 320, so the model saw the
  Statement's TITLE and none of its text; (2) lower-case "bug" embeds beside insects — an
  "Insect Attractant Lamps" passage was retrieved; (3) the FRAMING rule asked for a
  definition the results did not contain, and "In simplified terms" dressed the guess up.
  - **IES Statements are read whole and stored** (`src/lib/ies-statements.js`,
    `statements_json` = `[{title, page, date, text}]`, page = PDF index). Detected by the
    two phrases the client named, at the TOP of a page only: a heading "IES Statement on …"
    (or "IES Position Statement …") or a first sentence "The Illuminating Engineering
    Society (IES) recognizes …". Both ingest paths send `statements` (the dashboard always
    from the PDF, manuscript or not); `runDocumentIngest` stores it in its own UPDATE so a
    database without 0032 loses only that. Existing corpus: `scripts/backfill-ies-statements.js`
    (dry run by default; reads the PRODUCTION PDF from R2 — the local TM-15-20 has a blank
    page 2 — and only writes standards where one is found).
  - **A search reaches a Statement** (`pickStatements`, `collectIesStatements` in search.ts)
    when the query names its subject — a family in the title ("TM-15"), an acronym as
    printed ("BUG"), or TWO of the title's words ("bug rating"; one is not enough: "bug"
    alone is an insect, "rating" alone is an IP rating) — or when its standard is among
    the first 8 results. The reader gets a banner line (first of `supersessionNotices`,
    with a link to the page; also `iesStatements` in the payload, never the text), Guide on or off.
  - **The Guide receives the full text and may not sum it up.** Measured on Dan's question
    with the production results: "paraphrase closely" → 3/3 runs opened "the BUG rating is
    no longer being pursued as a comprehensive means…" (two positions melted into a third);
    adding "one sentence each, keep the qualifiers" fixed the body but 1 run in 4 opened
    "its use is no longer recommended", which the Statement does not say. The verdict came
    from the guide's own FIRST SENTENCE rule. Now the opening sentence is composed by code
    (`statementOpening`: "The Illuminating Engineering Society addresses this in the "…"
    (date), printed inside the front cover of …"), the model copies it, then restates at
    most three sentences one-for-one, then "The Statement itself gives the full wording."
    `ensureStatementOpening` puts the opening back when the model opens with something
    else (query-matched Statements only, `lead`). After that: 4/4 runs correct.
    **Trade-off to know:** the restated sentences are close to verbatim (about 60 words,
    unquoted, attributed) — faithful beat paraphrased here.
  - **Without the stored Statement the model answers "the bug rating is still
    applicable"** (measured). The backfill is not optional for this fix.
  - `ACRONYM_GLOSSARY` (query-expander.ts): BUG = Backlight, Uplight, Glare — expands the
    query and hands the Guide a catalogue fact. Applies to "BUG" as printed, or "bug"
    beside rating/classification/uplight/TM-15; "lighting that attracts fewer bugs" stays
    an insect question. New prompt rule NEVER DEFINE WHAT THE SOURCES DO NOT DEFINE.
    `cleanQuery` drops a quotation mark opening or closing the whole query.
- **#2 An edition that does not exist ("TM-30-22")** lists every edition the catalogue
  holds: current first (the family's own, or the standard it was merged into), then the
  deprecated ones newest → oldest, up to 8 (`findStandardLookupResults`,
  `document.requestedEdition`). `unknownEditionNote` is the catalogue note in the Guide
  card ("The Lighting Library does not hold a standard designated TM-30-22…").
  - Found on the way: ids carrying `+R2026`, `+R2023+E1`, `+E1+E2` were read as families of
    their own (`standardFamily`, `editionYear`, `baseEdition` now share `PRINTING_MARKERS`).
    That is what printed "LP-4-20(R2026) now includes the content of the deprecated
    LP-4-20" on unrelated searches, and a lookup of "LP-4-20" now answers with the
    reaffirmed document instead of calling it a deprecated edition of itself.
- **#3 Questions about the platform's own tools.** The tutorials WERE indexed (25, daily);
  the gate did not recognize "where are the illuminance tables?", "what is the compare
  versions tool", "where is the illuminance selector tool?" — none names an account or a
  subscription. `featureQuestion` (help-pages.ts, `PRODUCT_FEATURES`) recognizes a tool by
  NAME and only when nothing else is left in the query and no standard is named, so
  "ELECTRICAL ROOM illuminance selector" and "illuminance tables for hospitals" (both in
  the log) stay searches. The answer says what the tool is and where (`featureAnswerText`),
  links the tool first, then its tutorials. A RETIRED tool (Illuminance Selector, Reference
  Retriever) named inside an ordinary search adds a banner (`retiredToolNotice`). The
  bare name "Illuminance Tables" is a tool question (searched 6 times in a month, 3 as
  "Illuminace"). The help index now also reads each tutorial's How-To guide (`more`, half
  weight). "Can I download a PDF…" is a help question.
- **#4 A retry counter, not a session id** (`src/lib/search-attempt.ts`,
  `search_log.attempt`): 1 for a fresh question; 2, 3… when the same reader rephrased
  their previous question within 10 minutes (shared content words ≥ half of the shorter
  query; identical words = the same attempt). The previous query is held in KV for 11
  minutes as 32-bit word hashes keyed by account (`search-attempt:<scope>:<sub>`), never
  in D1. **Why not an id:** rows sharing any id can be counted, and `search_usage_daily`
  has each account's count per day — the join 0028 was built to prevent. Kill switch
  `LENSY_SEARCH_ATTEMPTS="off"`. Dashboard: "Rephrased" card and a "Questions readers
  rephrased" table; trending topics count first attempts only.
- **#5 `ies_id` blank in search_usage.csv:** `PEOPLE_LOOKUP_API_SECRET` was never set on
  EITHER Worker (Lens returns an empty map; AuthIES answers 404). All 276 accounts in the
  export do hold a member number in AuthIES. Fix = one value, `wrangler secret put` on both
  — done 2026-11-21 (AuthIES production + Lens); the export then carried an id on 417 of 417 rows.
- **Live since 2026-11-21:** migrations 0031/0032 applied, Worker deployed, TM-15-20's
  Statement backfilled, search cache flushed, help index and trending topics regenerated.
  Checked on production: Dan's BUG question opens with the Statement; "TM-30-22" lists
  TM-30-24, -20, -18; the three tool questions answer with the tool and its tutorials.
- **#6 Custom date range** — `GET /api/admin/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD`
  (whole UTC days, inclusive, ≤366; `lib/analytics-scope.ts`), and "Group this date range"
  runs the trending topics for it without replacing the stored daily ranking.
- **#7 Staff and demo searches are left out of analytics** (toggles to include them;
  the counts left out are shown). Staff = `isStaffSession` (session.ts): admin rights, a
  `staff`/`admin` invitation, an IdP role in `LENSY_STAFF_ROLES` (default
  `administrator,ies-staff`), or the bearer. Recorded as `audience = 'staff'` — a class,
  never an identity — from migration 0031 on; earlier rows cannot be classified. Demo
  searches are matched on the text of `src/frontend/utils/demo-searches.js`, which the
  search page and the Worker both read (so this covers past rows too).
- **#8 Trending topics are themes, with routine lookups counted apart**
  (`lib/trending-topics.ts`). The log is what made the old list bland: of 1,124 searches
  in 30 days about 840 are plain light-level lookups ("Desk", "OFFICE", "how should I light
  a classroom"). Now: rules file the routine ones first (`routineGroupOf`: designation,
  suggestion-launched row, platform question, lookup wording or ≤3 words with no
  `THEME_CUE_RE` word); pass 1 proposes themes from the rest, each with ≥2 query numbers
  as EVIDENCE (without that the model recited the prompt's example names) and a `type`
  it must label "space" honestly; pass 2 labels the open queries one line each
  ("12=T3") in batches of 50, in parallel. Code drops building types, catch-alls and
  names made only of space words, and tolerates a trailing comma (one real run in three
  had one, which used to cost the whole answer). Real log, 3 runs: Exterior Lighting
  Zones, Lighting Controls, Luminance, Light Trespass, Light Loss Factor, Glare/UGR,
  Color Temperature, Emergency Lighting, Circadian Rhythm — 9–12 themes of 3–19 searches
  each, ~30 s. The themes are small because the thematic searches ARE few.
- **Corpus scan, 2026-11-20 (dry run, first 12 pages of each current standard):** one
  Statement in the whole corpus — TM-15-20's — and no false positives. RP-8-25+E2 was not
  scanned (its R2 download hung for 20+ minutes; run `--id RP-8-25+E2` on its own).
- **Found, not fixed:** 46 current standards have no object in R2 under their `r2_key`
  ("The specified key does not exist") — 40 of the LM series and TM-21-21, TM-26-20,
  TM-28-20, TM-31-20, TM-35-19, TM-38-21. Search is unaffected; the backfill scripts read
  the local copy for them, where a Statement added to the published PDF later would be
  missing.

### The 11/12/26 Teams notes: table links, shared-collection options, table reader, help pages (2026-11-12)

No migration. No search-cache bump (flush the cache after the data step of #3).

- **#1 /illuminance-tables:** the committee name links to its ies.org page
  (`committee.url` the API already sent, same fallback rule as List Standards)
  and the table name links where "Open in Library" does — only for a reader
  who may open it; otherwise it stays text beside the padlocked link.
- **#2 "Save to My Bookmarks" asks how** (bookmarks.html `claim-modal`):
  Save as new / Merge into existing / Replace existing.
  `POST /api/projects/shared/:token/claim {mode, target_id}` (`claimMode`;
  no mode = new, the old behaviour). Merge skips what the target already
  holds (same per-collection identity as a save) and appends the rest;
  Replace swaps the target's saved searches AND details for the shared ones
  and keeps its id. The target must be the caller's and may not be the shared
  collection itself. Statements run as D1 batches of 50 (one transaction for
  an ordinary collection). The claim now also honours `share_expires_at`.
- **#3 RP-8 vertical illuminance — three reader bugs, not RP-8 only.**
  (1) `detectColumns` split a criteria table into two text columns at the white
  band between its Horizontal and Vertical blocks (RP-8-25+E2 p. 385): every
  Vertical cell became a nameless row. `gapSplitsCriteriaTable` (pdf-pages.js)
  refuses a gap with the table's header vocabulary on both sides.
  (2) "First value = horizontal" is wrong for a row that prints a vertical
  value only. Lines carrying a value or a criteria header now keep `spans`
  (`[{x, text}]`), the header's two "Lux @ m" cells give the block positions
  (`pagePlaneColumns`), and a lone value under the Vertical block is read as
  vertical (`isVerticalOnlyLine` → `parseDataRow(…, {verticalOnly})`). No
  positions → reading order, as before.
  (3) The Category letter was any letter before the value: "Lots 2 lx" → Cat. S
  and name "All Parking Lot"; "Avg:Min 30 lx" → vertical Cat. N; the Area
  marker → Cat. A on all 226 RP-43-25 rows. It is now a capital token of its
  own (or glued to the A/T marker), and never read where the header prints no
  Category column (`detectCategoryColumn`: "… T Lux @ m" = has one; RP-43-25
  and RP-8 do not).
  Also: a target ≥ 1,000 lx is printed "1,000 TS" with no "lx @"
  (`normalizeThousands`) — the value was lost and "T 2,000 0.91 m" stayed in
  the name (RP-29-25 23 rows, RP-3-26 4, RP-2-20+E1 1).
- **The check Dan asked for is `scripts/audit-illuminance-rows.js`** (read-only
  by default): re-reads each PRODUCTION PDF (R2 — the local copies of RP-29 and
  RP-6 are a page off) and diffs row by row with D1. 2026-11-12: 4 standards
  identical (RP-28, RP-30, RP-37, RP-4); 192 rows in 11 standards have a value
  on the wrong plane or missing (RP-2 76, RP-43 42, RP-29 23, RP-6 22 — "Target
  (vertical)", façades, mirrors, screens); 525 carry a category letter that is
  not one; 29 names change. Row counts are unchanged everywhere except RP-8
  (37 → 34). **Applied 2026-11-12:** `--apply` patched the 10 same-count standards
  by row code (515 rows, previous values saved first); RP-8 was re-ingested
  with a plain `ingest-pdfs.js --file … --id RP-8-25+E2` (34 rows, 3 pruned,
  all 34 with a vertical value, none with a category) — **never add
  `--applications-only` to a file ingest: that flag ignores `--file`/`--id`
  and only re-embeds every D1 row**; then the full row re-index (2,489) and a
  cache flush. The Elevator Lobbies row now reads Ver 8 lx, as printed. RP-8
  prints whole footcandles, so its 2 lx / 1 lx rows carry "0 fc" — that is the
  PDF's own text, not a reading error.
- **#4 Auto-suggest reads the top level.** `GET /api/applications/names` adds
  `groups` (the table banner, `Sub_Category`) and `g` per row; the banner is
  the first displayed level (first to be trimmed) and is matched but never
  decides where the path is cut — a banner-only match lists that banner's
  applications in table order. The tables print neither "hotel" nor "casino"
  (RP-9: "INTERIOR - HOSPITALITY", "Gaming"), so `ALIASES` in
  application-suggest.js maps everyday words to printed ones; plurals match
  both ways ("lobby" ↔ "Lobbies"); a whole word outranks a prefix. The search
  text of a suggestion still omits the banner (its INTERIOR/EXTERIOR would be
  read as a location filter).
- **#5 Help pages** (`src/lib/help-pages.ts`, `src/workers/help.ts`). A search
  about an account, subscription, lease, membership or how to use the product
  (`isHelpQuestion`, patterns; runs beside `isProductQuestion`, before the
  cache, English only) gets a fixed sentence plus up to four links
  (`helpLinks` on the Guide card) and no cards, no retrieval, no model — Lens
  does not answer it. "What is IES Lens?" now carries the three links too.
  The daily cron (and `POST /api/admin/help-pages/refresh`; status at
  `GET /api/admin/help-pages`) rebuilds a KV index (`help-pages:index:v1`):
  every tutorial from the catalogue + staff edits, and each page's sections.
  **The two ies.org pages are readable from the Worker** (first refresh,
  2026-11-12: 40 sections from the Lighting Library page, 23 from the
  sustaining page, 25 tutorials). From a desktop the same pages answer the
  site's bot challenge (403 "Just a moment…") and the WordPress REST API
  returns both with empty content, so do not test the indexer from a local
  machine. If a refresh ever reports a page as not read, the curated `topics`
  in `HELP_PAGES` route it, and IES can allow the indexer (User-Agent
  `IES-Lens-Help-Index/1.0`, optional header `X-IES-Lens-Indexer` = secret
  `HELP_INDEX_TOKEN`). The tutorials catalogue file now assigns to
  `globalThis` when there is no `window`, so the Worker imports it.

### The 11/13–11/14/26 Teams notes: Guide-off notice, "Cite as", featured tutorials, padlocked suggestions (2026-11-13)

No migration. No search-cache bump.

- **#1 "AI Guide is disabled in your profile."** A small box immediately above
  the "## Results" heading (`#guide-off-notice`, `paintGuideOffNotice` in
  index.html) after a search the reader ran with the Guide off BY CHOICE —
  decided when the search starts (`guideOffByChoice`), so never at the daily
  cap (that notice is its own, and the switch cannot be turned back on) and
  never when a Guide card is on screen anyway (a product/help answer). The
  click is the profile switch's own press (`toggleFilter('guide')`, saved to
  the account) and applies to the NEXT search, as asked; the box then reads
  "AI Guide is enabled for your next search. Search again now".
  `renderFilterPills` repaints it, so the menu switch and the box cannot disagree.
- **#2 "Cite as" under every bookmark** (`src/lib/cite-as.ts`, attached on
  READ by `withCiteAs` in api.ts as `cite_as: {text, url, line}`):
  `Illuminating Engineering Society. <designation> <title>, Table A-1, p. 38.
  New York: IES; YYYY, <page link>.` One builder for the collection page, the
  shared view, the print-out (same DOM, not `.no-print`), the share email
  (HTML + text), the mail-app fallback and the CSV (a new LAST column
  "Cite As" — the client's seventeen keep their positions). Standard facts are
  live from D1; only the locator is the item's own:
  - table = `, Table X` in the saved citation, else the listed table's title,
    else a legacy snapshot's `Table_Ref`; a passage / ToC bookmark cites
    `Section N` (or `Annex A`); a reference cites the page; a whole standard
    and a definition cite no table/page. Page = the printed label; link = the
    item's own Library URL (PDF index), else the standard's front link.
  - designation is the FULL one ("ANSI/IES RP-43-25"; Dan's sample reads
    "RP-##-yy") — ids are not always printable ("ASHRAE-IES-90.1-2025", "LS-1").
    Confirmed by Dan 11/19/26: "ANSI/IES" stays unless space/legibility suffers.
  - **year = the REAFFIRMATION year when the designation prints one** (Dan,
    11/19/26: "…00(R##) or …00(R####)" → that year, "for citations (and List
    Standards, etc)"; `reaffirmationYear` reads "(R25)", "(R2023)", and the id
    forms "+R2026" / "+R2023+E1"; 31 standards on the day), **else the
    designation's edition year, never `published_date`** — the portal date is the
    Library release day (2025 for RP-6-24 and RP-1-24, 2026 for RP-29-25); it is
    only the fallback for a designation with no year. List Standards
    (`reaffirmationYearOf` in contents.html) ignores a portal date older than the
    reaffirmation, and the search page's Date sort uses the same rule.
  - every standard is cited in the IES format, ASHRAE/IES 90.1 included (Dan,
    11/19/26: "IES actually publishes that portion of the standard").
  - a catalogue title that is not a title ("RP_2705Cover", the bare id) is
    omitted; a definition bookmark is filed under `LS-1-25` while D1's row is
    `LS-1` (`catalogueIdFor`); a standard D1 does not hold gets no line.
- **#3 Featured tutorials.** `featured: true` in the catalogue (overview,
  quick-start) → an amber (?) before the title in Contents (bold) and on the
  card, which also wears an amber border and "Start here". By flag, not by
  position, so reordering the list keeps the mark on the right two.
- **#4 Application suggestions are padlocked for Non-Subscribers** (supersedes
  "Subscribers only" below). `GET /api/applications/names` is routed apart from
  the rest of `/api/applications` (staff only since c2083e6): any reader who may search
  gets the names, and below `full` WITHOUT row codes (`withCodes: false` →
  every `c` is ''), so there is nothing to pin. The page greys the rows, swaps
  the table icon for 🔒, gives them no `data-query` (a click runs no search and
  lights the notice), and prints the client's line under them: "Illuminance
  Table contents are only available to subscribers. Click here to subscribe."
  The Subscribe link opens on mousedown — the input's blur closes the box
  before a click would land.

### The 12/03/26 Teams notes: comp Edit, Unique users (2026-12-03)

Migration **0033** (`search_usage_daily.staff`). No search-cache bump.
Order: migrate → deploy (both changes fail soft without the migration).

- **#1 Comps are editable** (Admin → Comp access → Edit): end date, email, name,
  admin note. `parseGrantEdit` (comp-access.ts) keeps only what changed; start
  date and documents stay as granted (a different grant — revoke + recreate).
  AuthIES follows: a new end date or note re-pushes (upsert on source_ref +
  email); a new email revokes the OLD address then pushes the new one; an end
  date already past revokes (AuthIES refuses a window that is over); a revoked
  row is never re-pushed. Without `COMP_GRANTS_API_SECRET` an email change
  clears a manual "applied" stamp. Revoke now names no email, so it ends the
  grant at every address it was ever pushed to.
- **#2 "Undo applied" vs "Revoke":** Undo applied only clears the stamp on the
  Lens row (no call anywhere) — it is now hidden for rows AuthIES applied,
  where it would have labelled a live grant "pending". Revoke ends that one
  grant in Lens and AuthIES. Neither touches a subscription, a lease or another
  comp: the Vitrium webhook admits by role first and reads comps only when the
  role does not admit, and each grant has its own source_ref.
- **#3 "Unique users"** card after Searches: `COUNT(DISTINCT email)` over
  `search_usage_daily` for the window's days (search_log has no identity, by
  design). Staff follow the page toggle — the row's `staff` marker
  (recordSearchUsage, from 0033 on) or a staff/admin invitation for older rows
  (an IdP-only staff role before 0033 is counted as a user). Demo searches
  cannot be left out (no query text in that table).
- **"Unique users per day" chart** (Dan's follow-up, same day), below Searches
  per day, same bar style: height = accounts that searched that day, lower
  segment = **first-time** users (the account's earliest `search_usage_daily`
  row in the WHOLE table, not the window), rest = returning. `users.perDay`,
  `users.firstTime`, `users.since` in the analytics payload. Counting began
  2026-11-02 (migration 0028), so the first days read every returning reader as
  first-time; the chart says so when the window reaches that date. No migration.

### RP-10 leads for spaces found in many building types (Dan, Teams 12/03/26)

"Give RP-10 some higher priority for illuminance table result cards …
particularly if a specific lighting application is not specified … 'lighting
hallway' → RP-10 first, then RP-28, RP-11, RP-3 …; 'school corridor' → RP-3
circulation lighting first, followed by RP-10, followed by anything else …
hallway = corridor = passage = passageway = circulation."
`src/lib/common-applications.ts`; `SEARCH_CACHE_SCHEMA` → **v28**. No migration.

- **The order:** `[pinned definitions] [named building type's cards for the
  space] [RP-10 table cards for the space] [everything else, unchanged]`
  (`prioritizeCommonApplications`), applied in handleSearch BEFORE the Guide and
  again AFTER the AI curation (the rerank would undo it). The Guide gets a
  matching catalogue fact (`commonApplicationsFact`) naming who leads. Skipped
  on comparisons, multi-queries and pinned searches; RP-10 never leads an
  exterior question (`isExteriorQuery` → RP-43 stays the exterior default).
- **Building type** = a fixed vocabulary → family (`CONTEXTS`: school → RP-3,
  hospital → RP-29, senior → RP-28, apartment → RP-11, hotel → RP-9, office →
  RP-1 …). **Space** = the query's words left after the building type and the
  filler. A card belongs to the space by its own NAME: a table row by its levels
  BELOW the top one (every RP-10 row sits under "Transition Circulation Spaces"),
  a passage by its section title. No name match → nothing moves ("kiln room").
- **"circulation" reached through the group is weak:** an RP-10 row moves only
  on a strong match (its lobby rows are "Circulation, elevator lobbies"), while
  the named building type's standard moves on any match — RP-3-26 titles its
  corridor guidance just "§10.5 Circulation", and **RP-3's illuminance table has
  no corridor row at all**, so that passage is what "RP-3 circulation first" is.
- **Desks:** RP-10 files desk work as "Reading, Writing › Handwritten work /
  Print media / Computer, Tablets"; `SPACE_ALIASES` maps desk/desktop/
  workstation to words found only in those rows ("print" also names copy rooms).
- **Retrieval:** the five words are one SYNONYMS group in query-expander (each
  expands to all five; "hallway" used to expand to nothing). Measured on the
  live index: "lighting hallway" → RP-10 "Circulation corridors" becomes the
  #1 application match (0.703, was behind RP-28/RP-11). The RP-10 probe also
  admits a row whose name holds the space at score ≥ 0.5 (`rowNameMatchesSpace`),
  named rows first within its 4-row cap.

### A comp may run as long as a lease: 1096 days (Dan, Teams 11/20/26)

"For the 12/3 Symposium we need to provide 3-year 'lease' comp access to a
single document, limited to registrants … any reason we can't extend the 'comp'
max duration to 1095 days?" None: 730 was a typo guard. `MAX_DAYS` in
comp-access.ts and the form's `max` are now **1096** (a purchased lease's
length). No migration.

- **AuthIES must be deployed first.** Its `MAX_COMP_DAYS` was also 730 and now
  equals `MAX_PURCHASE_DAYS` (1200). Lens sends an INCLUSIVE end date, so N days
  arrive there as N + 1 — which is also why a 730-day comp was always refused
  at the old cap. Until AuthIES is live, a comp over 729 days is recorded and
  emailed but stays "awaiting Vitrium" (`window_too_long`); Retry applies it.
- **A comp is not a lease in two ways:** it grants the standard's own Vitrium
  document only (no `lease_addon_doc_ids` — the copy/paste files of the eight
  add-on standards), and it gets no 30-day expiry reminder (lease-reminders.ts
  reads `purchases`).
- 200 recipients per request (`MAX_RECIPIENTS`); a larger roster is split.

### Comps for the staff tools: `GET /api/staff/comps` (Dan → Shane, 2026-11)

"Pull Lighting Library comps and display them in Wicket and/or Lightroom - so
all staff can see at a glance every product a user should have access to …
COMP: each specific document — start date, end date, note · COMP: Subscription —
start date, end date, note." `src/workers/staff-comps.ts`; contract for the
caller in `docs/STAFF_COMPS_API.md`. No migration.

- **Read where the comp lives, not copied into Wicket.** AuthIES's Wicket
  client is read-only by policy, and a second copy is a second thing to keep
  true. A staff tool (Light Room) calls Lens server-to-server with every email
  the person has (`?email=` repeated or comma-separated, ≤10 — a comp is
  matched by email) and prints the answer.
- **One entry per line to display:** a document comp of N documents → N
  entries (same `grantId`), `label` "COMP: <designation> <title>"; a `lens`
  scope row → "COMP: Subscription". Each carries `startsAt`/`expiresAt`
  (inclusive), `note`, `grantedBy`, `state` (active / scheduled, plus expired /
  revoked with `history=1`; expired is derived from the window) and `applied`.
- **Not `/api/entitlements`:** that one is the member's own "what can I open
  today" (documents only, purchases included, applied rows only). This one is
  comps only, includes the subscription comp and the staff note, and SHOWS a
  row that has not reached the Library (`applied: false`) — the row staff most
  need to see. Hence its own secret, `STAFF_COMPS_API_SECRET` (unset → 404).
- **Not built:** the Light Room side (its repo is not ours to reach from here),
  and purchases/membership access are not in the answer — comps only, as asked.
  (Purchases: see the next section.)

### Comps and purchases for Light Room: `GET /api/staff/library-access` (Dan, 2026-12)

Dan: "all access grants on the same page. Individual subscriptions, assigned
Sustaining Organization subscriptions, Leases, comps." Light Room reads
memberships, sustaining seats/assignments and Wicket-held subscriptions from
Wicket; comps and SureCart purchases live only here.
`src/workers/staff-library-access.ts`, contract in `docs/STAFF_COMPS_API.md`.
No migration.

- **Answer:** `{ emails, history, comps, purchases }`. `comps` is exactly
  `compsForEmails` (so `/api/staff/comps` is kept unchanged for any caller
  built on it); `purchases` is the `purchases` table, leases and subscriptions
  only — `unmapped` and `ignored` rows grant nothing and are not listed.
- **Same model as a comp:** `state` (expired derived from the window,
  `revoked` from the status, with `revokedReason`), `applied` from
  `authies_applied_at` and shown, not hidden, when false.
- **Same bearer and query** as `/api/staff/comps` (`parseStaffQuery`,
  `STAFF_COMPS_API_SECRET`, unset → 404). A failure on either table is one 500:
  half an answer would read as "has no purchases".

### Application names in the search auto-suggest (Dan, Teams 11/11/26)

"Auto-filter would continue to display document titles (under the 'Standards'
header) but also display application names (under a new 'Illuminance
Recommendations' header) … always displaying Document Designation &
Application Name in full but truncating top hierarchy as necessary to fit each
result on a single line: e.g. 'RP-9-23 Lobbies > Reception Lobbies > Desktop'."
No migration; no search-cache bump (a new filter field only adds cache keys).

- **Names come from one fetch, matching runs in the page.**
  `GET /api/applications/names` (`buildApplicationNames`,
  `src/lib/application-names.ts`) serves every Active row of a current
  standard as `{standards, applications:[{c, s, p}]}` — code, standard, the
  App…App_s6 path; no value, page or note. 2,492 rows = 267 KB (32 KB gzip),
  `Cache-Control: private, max-age=600`. The matcher is
  `src/frontend/utils/application-suggest.js` (classic script, global
  `LensApplicationSuggest`, tested from `application-names.test.js`); a
  keystroke costs ~1 ms and no request.
- **Subscribers only — until 11/14/26 #4** (see the section above: the client
  made the product call, and Non-Subscribers now see the names padlocked,
  served without row codes). Pinning a row is still a subscriber's action.
- **A suggestion is a hierarchy PATH, not a row**: every typed word must begin
  a word somewhere in the path, and the path is cut at the deepest level a
  word reaches. So "Information Desks" is one suggestion, not its Min and Max
  rows, and Lighting Zone / Class of Play variants do not flood the list.
  Rank: last level equals the typed text → starts with it → holds every word →
  rest; then shallower path, shorter name, document order. Up to 8.
  (`Sub_Category`, the table banner, joined the path on 11/12 — see above.)
- **One line per row**: designation and the last level never shrink;
  `fitApplicationSuggestions` drops levels from the TOP ("… > Lobbies > …")
  until the row fits, measured after the box is laid out. The full path is the
  row's tooltip.
- **A click pins the rows** — the search does not trust the embedding to rank
  the picked application first. The suggestion's row codes (≤12,
  `MAX_PINNED_APPLICATIONS`) travel as `filters.application_codes`;
  `runSingleSearch` step 3e adds them to the pool at score 1 (Active rows only,
  read from D1; the deprecated-edition filter still applies), and
  `pinApplicationsFirst` holds them at the top after the AI curation. A pinned
  search is never split as a multi-query (names carry commas), never a version
  comparison, and drops the zone filter inferred from the query (a label like
  "Lz3 (and Lz4 curfew)" would test the mostly-empty `Lighting_Zone` column and
  remove the picked rows). The page keeps the pin while the box still holds the
  suggestion's text (`pinnedApplication`), and switches Illuminance Tables +
  Interior/Exterior back on so the card is displayed.
- **Known limit:** re-running the same text from Recent has no pin, so it is an
  ordinary search (and a name with commas is split as a multi-query).

### The 11/06/26 Teams notes: printed page numbers, a cleaner ToC, ToC bookmarks (2026-11-09)

Migration **0029** (`standards.page_labels_json`); `SEARCH_CACHE_SCHEMA` → **v27**.

- **Pages print as the document prints them.** Dan: "P.42 here should print as
  'p. 33' … that is all the Lens user should ever see." (Not a regression — Lens
  had always shown the PDF index; see the old limit note below.) The IES PDFs
  carry their folios as /PageLabels, and pdfjs `getPageLabels()` matched the
  printed folio on every current standard checked (RP-1-24: index 42 → "33",
  71 → "62"; RP-8-25+E2 chapter-paged: 150 → "6-1", annex covers "Aa").
  `src/lib/page-labels.js` validates them (refuses Word's "Sec1:3", repeated or
  non-counting labels; stores nothing when labels equal the index). **Links keep
  the PDF index; only display changes.** `attachPageLabels` (search.ts, after
  the asset chips, before the Guide) adds `pageLabel` to excerpts, assets and
  reference chips, `citationPageLabel` + a relabelled `citation`; the Guide's
  prompt shows the label, so it WRITES "p. 33"; `sectionLinks.pages` is keyed by
  the label and each labelled entry carries `labeled` + `pageOffset` (index −
  folio, when constant) so the UI resolves any printed page the Guide names —
  and leaves it unlinked rather than guess when it cannot. Curation matches the
  Guide's printed pages. Saved bookmarks store the index; `withSavedPageLabels`
  (api.ts) adds `page_label` and rewrites a "…, p. 42" title on READ, so the
  collection page, share email and CSV print the folio for old saves too. The
  ToC endpoint returns `label` per entry.
- **Where labels come from:** both ingest paths send them (`parsePDFNode` →
  `pageLabels`; the dashboard's browser sends `doc.getPageLabels()` with page
  batch 1), and `runDocumentIngest` replaces the column only when the caller sent
  the field. The existing corpus is filled by `scripts/backfill-page-labels.js`
  (dry run by default; `--apply`): local PDF when its page count matches D1,
  else the row's R2 object. **Applied 2026-11-09:** 211 of 248 standards
  labelled (incl. RP-8-25+E2, whose glossary pages read "GLa"/"GL-1"); 7 PDFs
  carry no labels (current: TM-35-19, LM-63-19 — they keep the index); the rest
  are refused (Word's "Sec1:3", deprecated RP-8-21/RP-8-18 …) or identical to
  the index. Wrangler 3's `r2 object get` and `kv key put` reject `--remote`
  (remote is their default).
- **ToC cleanup (`cleanOutline`, section-titles.js), applied on READ** in the
  outline API and the Guide's outline links, so no re-ingest: (1) "Proposed
  change" — field 5 of the ANSI change-proposal form, in 59 current outlines —
  is always dropped; (2) once a document numbers ≥2 chapters "N.0" (109 of 110
  current standards), a bare integer entry is never a heading (RP-41's "7 As
  designed by theater lighting designer", "2 Nave, prayer hall", bibliography
  lines, table cells). ASHRAE/IES 90.1 numbers chapters bare and is untouched.
  Not addressed: column-bleed titles ("4.3 Power Overview need to be managed")
  — Dan expects MS-Word publishing to be the real fix.
- **"+ Bookmark" on ToC entries** (contents.html, `tocBookmarkButton`): appears
  on mouse-over (always on touch screens), saves the same Document payload a
  passage bookmark does (citation + section + printed page, PDF index, page
  link) through `/api/projects`; locked with 🔒 for Non-Subscribers (the API
  refuses anyway).
- **To take effect:** `npm run db:migrate:remote` → deploy →
  `node scripts/backfill-page-labels.js --apply` → flush the search cache.
  Before the migration the code fails open (no labels = today's behaviour).

### Tutorials search box (Dan, Teams 11/09/26 #1)

`/tutorials` has a search box above Contents (client-side, `searchTutorials`
in tutorials.html; no API, no migration). Every query word must appear in the
title, description or step-by-step guide (a pasted `guideHtml` included); each
word scores by its best field — title 100, description 10, guide 1 — plus a
bonus when the whole phrase is in the title; ties keep catalogue order. Words
are suffix-stemmed and prefix-matched ("compare" finds "Comparing"), matches
are highlighted, and the query lives in `?q=` so a search is linkable. Results
render INTO `#sections` so no tutorial is in the page twice (a duplicate
`player-<slug>` id would break the guide's timestamp seek).

### List Illuminance Tables (Dan, Teams 11/09/26 #2)

Layout + admin fields: `pdfs/Others/261109 List…mTables.pdf` (Dan's mockup).
Migration **0030** (`standards.has_illuminance_tables`,
`illuminance_tables_json`). No search-cache bump — search does not read them.

- **The page lists only what staff entered** ("extremely sensitive data sets
  … never misses one or misrepresents one"). A standard appears when it is
  **Active AND "Has illuminance table?" is ticked** (Dan's LOGIC box) in Admin →
  Standards → Edit, which holds one row per table: title + **printed** first
  page, add/delete. Nothing extracted reaches the page unreviewed.
- **Printed page in, PDF index stored** (`src/lib/illuminance-tables.js`,
  `resolvePrintedPage`): the typed label must name exactly ONE page of the
  document's `page_labels_json`, else 400 naming the row; without labels the
  number is the index, bounded by `page_count`. Stored as `{title, page, label}`.
  On read the label is re-taken from the CURRENT labels, so a re-ingest that
  re-paginated cannot print a stale "p. 60" beside a link that moved; Edit
  and Index health flag such an entry `stale`.
- **"Suggest from index…"** in Edit offers the distinct `applications.Table_Ref`
  of the standard's search rows (titled from `assets_json` captions) plus any
  caption reading like an illuminance/criteria table. Added only by a click.
- **Index health cross-check:** an Active standard whose search rows come from
  a table the list does not carry (or that is not ticked at all) is a warning.
  On 2026-11-09 that is all 15 table standards until staff fill the list —
  expected, and the point. RP-8-25+E2's Table 17-x (in Dan's mockup) has no
  illuminance rows, so only a caption suggestion or a hand entry lists it.
- **Public** `GET /api/illuminance-tables` (before the session gate) +
  `/illuminance-tables` (auth-gate `data-public`, List Standards' header,
  sidebar, Open in Library / Subscribe / Lease rules). Table "Open in Library"
  and Bookmark are padlocked for non-openers / non-subscribers, never hidden.
  A bookmark is `result_type: 'tables'` ("Illuminance Table"), no application
  code (synthetic `excerpt:` code), `application_name` = the table title.
- In every Lighting Library Tools menu: `site-menu.js` + index.html's own copy.
- **Deploy order: migration first** — Admin → Standards → Edit SELECTs the
  new columns (the public endpoint and Index health fail soft without them).
- Also fixed: `uploadStdCover` (Edit → cover "Replace…") was never exported
  from the admin module script, so its `onchange` threw.
- **Pre-fill (Dan, 11/10/26: "pre-filling would be very helpful"):**
  `scripts/prefill-illuminance-tables.js` (dry run by default, `--apply`,
  `--captions`, `--local`) writes the "Suggest from index" list into every
  current standard that has none, and **never ticks the box** — nothing is
  public until staff review it in Edit and tick it. Each pre-filled row carries
  a `note` (shown in Edit only; the validator drops it, so a staff save clears
  it); Index health reads "pre-filled, awaiting review" for those standards.
  Dry run 2026-11-10: 15 standards, 33 tables; caption-only matches (9, mostly
  not illuminance tables — RP-40-19's cargo table is the real one) are left to
  staff.
- **Suggestions distrust the data** (`suggestIlluminanceTables`): a caption
  that is a cross-reference or column bleed (`usableCaption`: RP-43's
  "(see Section A.3). These values…", RP-37's "(Annex A)") gives neither title
  nor page → flag `untitled`; italic-glued words are split (`tidyCaption`:
  "forInteriorRetail"); and when the captions on the rows' own pages name
  OTHER tables, the stored `Table_Ref` is wrong → those tables are proposed,
  flag `mislabelled`. **RP-8-25+E2's 37 search rows are stored as "Table A-1"
  but sit on pp. 385–394 = Tables 17-1/17-2** (parking lots/garages) — an
  extractor mislabel worth fixing at ingest; RP-8's ~15 other criteria tables
  (highways, intersections, crosswalks, rest areas, work zones) have no search
  rows at all.
- **Deploy order slipped once:** the code reached production before migration
  0030 (2026-11-10), which breaks Admin → Standards → Edit until
  `npm run db:migrate:remote` runs. Order: migrate → deploy → `--apply`.

### Search usage per account, no search content (Dan, 2026-11-02)

"A data export on Lens Admin that counts search usage per user without any
search content. 'Total searches per day' per user is likely the safest."
Migration **0028** `search_usage_daily` (day UTC, email, person_uuid, tier,
searches); `recordSearchUsage` (`src/lib/search-usage.ts`) is called in
`handleSearch` right after validation — the daily cap's counting point, cache
hits included, cookie sessions only, fail-soft. Export:
`GET /api/admin/search-usage.csv?from=&to=` (Admin → Maintenance → Data
exports). Personal by necessity, the opposite of search_log: it stores no
query and no time finer than a day, so the two cannot be joined — keep it that
way. The file is `search_usage_YYYYMMDDHHMM.csv` (UTC, Shane) and carries an
`ies_id` column (Dan: "IES ID (account number)") read at download time from
AuthIES `POST /api/people/lookup` (`src/lib/people-lookup.ts`, bearer
`PEOPLE_LOOKUP_API_SECRET` — the same value on both Workers, its own secret
because COMP_GRANTS_API_SECRET is documented as reading no member data);
blank when the secret is unset or AuthIES fails. **Not built yet:** the account's company (Dan's "if assigned via a
Sustaining Member"). Lens never sees it — the cookie carries no organization
and AuthIES does not store the sustaining seat's org — so it needs AuthIES to
capture the organization from the Wicket membership sync and expose it;
`person_uuid` is kept for that join.

### The 10/30/26 Teams notes: lease add-on files, tutorials polish (2026-10-30)

Migration **0027** (`standards.lease_addon_doc_ids`). No search-cache bump.

- **A lease can unlock more than one Vitrium document.** Dan: eight standards
  leased for 3 years "need to have an additional Vitrium file provided with
  purchase … copy/paste access … the webstore must unlock the existing Vitrium
  file plus this additional file." `lease_addon_doc_ids` (JSON array of
  GUIDs) is read by `resolveStandardForProduct` (`leaseAddonDocIds`, cleaned
  by `parseLeaseAddonDocIds`: lowercased, de-duplicated, never the standard's
  own id, junk ignored rather than thrown) and `leaseDocuments` (surecart.ts)
  pushes `[own, ...addons]` to AuthIES with parallel labels. Leases only:
  subscriptions and comps are untouched; the buyer email is unchanged (Dan:
  "no additional instruction"). Editable in Admin → Standards → Edit ("Lease
  add-on Doc IDs"). The migration seeds Dan's table: "TM-27-20(R25)" →
  TM-27-20+E1, "LM-63-19(R25)" → LM-63-19, and **"TM-41-23" → TM-41-24** (the
  only TM-41 in the catalogue — flagged to the client). A lease granted BEFORE
  an add-on is set needs a staff Retry to pick it up (no lease existed yet on
  the day). **Deploy order: migration first** — the catalogue SELECT names the
  new column.
- **Tutorials page:** subtitle per Dan; an amber callout "For further
  assistance, use the feedback form" (`FEEDBACK_URL`'s form); the bullseye
  (Lighting Library) and angled Lens mark (IES Lens) beside those section
  titles in Contents, the section headings and the single-tutorial eyebrow
  (`SECTION_ICONS`); the bullseye beside "Browse Lighting Library" in the
  header (on a phone, where the label hides, it is now the link). A spinner
  "Loading video…" replaces the black box until the iframe's `load` / the
  video's `loadedmetadata` (one capture-phase listener; `error` clears it too) —
  it covers the wait for the embed, not Loom's own buffering inside it.
  Anchors (`/tutorials#quick-start`, the webstore's link) land below the sticky
  header (`scroll-margin-top`).
- **Placeholder tutorial `accessing-leased-documents`** ("Accessing Your Leased
  Documents", end of Getting Started) — Dan records it; staff paste the Loom
  link in Admin → Maintenance → Tutorials. The webstore's "How to access your
  leased documents" link is `https://lens.ies.org/tutorials/accessing-leased-documents`.

### The 10/22–10/27/26 Teams notes: shared-bookmark buttons, Toolbox, analytics, lease reminders (2026-10-28)

Migration **0025** (`search_log.ai_guide`, `purchases.expiry_reminder_*`); first
cron trigger (`0 10 * * *`, `scheduled` in api.ts). No search-cache bump.

- **Saved-item buttons follow List Standards (10/22 #4).** `withStandardFacts`
  (api.ts) attaches `standard_current`, `buy_url`, `lighting_science` to the
  owner's and the shared collection reads, live (a superseded standard stops
  offering a lease). bookmarks.html: Subscribe instead of Open in Library for
  a reader who may not open it (anonymous/guest/none; a member only opens the
  current Lighting Science Collection; LS-1 always open), Lease Standard for a
  current edition (store search when no `buy_url`). Unknown standard → the
  saved link, no lease.
- **Committees (10/23 #1):** D1 `author` set by hand — LS-1 "Nomenclature
  Committee", ASHRAE-IES-90.1-2025 "ASHRAE/IES". `isJointBodyCredit`
  (committees.js) prints an acronym/acronym credit as typed, no "IES" prefix.
- **Share feedback → `https://lens.ies.org/feedback`** (Dan, 11/04/26: one
  stable address to link to). The Worker 302s it to the MS form
  (`DEFAULT_FEEDBACK_FORM_URL` in api.ts, overridable with the
  `FEEDBACK_FORM_URL` var); every page links `/feedback`, so moving the form
  is a one-line change. "Technical support" stays ies.org/contact-us.
- **IES Standards Toolbox** in every tools menu (`TOOLBOX_URL`, index.html +
  site-menu.js), and under the AI Guide a note per TM-30 / TM-35 / TM-21 the
  answer names (`TOOLBOX_CALCULATORS` in index.html; all three link the
  Toolbox page, where the calculators are listed — Dan, 10/28/26).
- **Analytics (10/27 (D)):** "AI Guide on" = share of searches whose request had
  the toggle on (`guideRequested`, before any suppression); "Accounts with Guide
  off" = `user_preferences` rows whose saved `ai_guide` is false (default on,
  only a press is saved). Trending topics: `src/lib/trending-topics.ts` — the
  70B model only GROUPS the top 250 queries of the last 7 days (30 if <100
  searches); counts are summed from search_log; stored in KV
  `analytics:trending-topics` by the daily cron or "Regenerate now".
- **Lease reminders:** `src/workers/lease-reminders.ts`, daily — a granted,
  active lease ending within 30 days gets `buildLeaseExpiryEmail` once
  (stamp `expiry_reminder_sent_at`); `SURECART_NOTIFY=off` silences it too.
- **`SURECART_LENS_PRODUCTS` now names both Library products** — Dan: everyone
  who subscribed through 11/1 is converted to "Lighting Library with IES Lens".
- **Every catalogue field is editable in Admin → Standards → Edit** (Alex,
  2026-10-28: "todo debería ser posible desde el admin"): title, full
  designation, authoring committee, description, cover (upload, R2
  `covers/<id>`, `thumbnail_url = /api/covers/<id>?v=<ts>` so the day-long
  cache cannot show the old one), **Vitrium Doc ID** (GUID; also written to
  `applications.Vitrium_Doc_ID`, as sync-metadata does) — alongside the
  existing link/date/lease/collection. A current standard with no Doc ID is a
  warning + "No Vitrium Doc ID" chip: a webstore lease or comp of it is
  recorded but never granted. The Doc ID is the portal JSON's `Id` (verified
  on G-1-22). sync-metadata stays for BULK imports only.
- **D1 `buy_url` = the SureCart lease product page** (58 rows rewritten
  2026-10-28 from `surecart:setup products`). The purchase mapping is
  slug-first, so this column IS the product → standard mapping: it is what
  makes LM-28-20 / LM-37-20 (store SKU wrongly `LM-48-20`) and LS-6-20+E1 (SKU
  resolves to the deprecated LS-6-20) grant the right document.

### Tutorials are self-hosted, one permanent URL each (client, 2026-10-28)

"Can you create WP pages for each (or embed video files from our server …) so
the URLs remain static with eventual content updates, and to remove Loom
branding?" (`pdfs/Others/Tutorials.pdf` holds the Loom How-To Guides.) Built on
lens.ies.org, not WordPress: no WP access was needed and the page was already ours.

- **One page, two URLs.** `/tutorials` lists everything; `/tutorials/<slug>`
  is that tutorial alone (guide open, previous/next). The Worker hands the slug
  path the same `tutorials.html` (`tutorialPageSlug` in `workers/tutorials.ts`),
  which reads the slug off `location.pathname`.
- **The catalogue** is `src/frontend/utils/tutorials-catalogue.js`
  (`window.LENS_TUTORIALS`) — titles, summaries, the Loom fallback URL and the
  transcribed guides. The admin dashboard reads the same file. **Never rename
  a published slug**: it is the URL in emails and the R2 key.
- **Videos live in R2** at `tutorials/<slug>.mp4` (+ optional poster
  `tutorials/<slug>.jpg`), uploaded in /admin → Maintenance → Tutorial videos
  through the existing `r2-multipart` route (its key regex now admits that
  namespace) and removed with `DELETE /api/admin/tutorials/<slug>?kind=`.
  Public `GET /api/tutorials/media` lists what is hosted; `GET|HEAD
  /api/tutorials/media/<slug>.mp4` streams with a real **206 + Content-Range**
  (Safari will not play an MP4 without it, and seeking needs it). The page adds
  `?v=<uploaded>` so a replaced video is never a stale cache hit.
- **Loom is the fallback only** — a tutorial with no upload embeds Loom with its
  chrome turned down (`hide_owner`, `hide_share`, `hide_title`,
  `hideEmbedTopBar`); nothing links to loom.com any more. The guide's step
  timestamps seek the self-hosted player (plain text under Loom). The guides'
  screenshots are not reproduced; the timestamp plays that moment instead.
- **"Video Overview"** (welcome window + every email, `VIDEO_OVERVIEW_URL`) now
  points at `/tutorials/overview`, so sent emails survive a re-recorded video.
- **Edits to the Loom AI text:** "This Loom …" → "This video …", "IS Lighting
  Library" → "IES", a garbled sentence in the Shapes summary fixed. The
  Lighting Library tutorials were reordered (troubleshooting → highlighting →
  underlining → notes, as the notes guide itself recommends), and the old
  invented "IES Lens" placeholder entries were dropped.
- **Still owed by IES:** the MP4s (Loom → Download, then upload), the
  Transition video (slug `transition`, title a placeholder), and How-To Guides
  for the overview and the two membership videos. Tests:
  `src/workers/tutorials.test.js`.
- **10/29: Loom stays the player; staff edit tutorials in /admin.** Dan: "keep
  them all as Loom embeds" (speed, captions, caption language) — MP4 upload is
  now an optional, secondary action. Maintenance → **Tutorials → Edit** sets a
  tutorial's Loom link, title, summary and How-To guide (paste Loom's guide or
  any rich text). Stored in D1 `tutorial_overrides` (migration **0026**, NULL =
  catalogue value); served with the media manifest (`overrides`); PUT
  `/api/admin/tutorials/<slug>`. The guide is sanitized
  (`src/lib/tutorial-guides.js`, the definitions allowlist generalized as
  `sanitizeAllowlistedHtml`) and every image — Loom CDN link, data: screenshot,
  Word paste — is copied to R2 `tutorials/guides/<slug>/<sha256>.<ext>` and
  served content-addressed from `/api/tutorials/guide-assets/…`, so a guide
  never depends on Loom's expiring image links. Uncopyable images are dropped
  and counted. Slugs, sections and order still live in the catalogue file.

### The 10/29/26 Teams notes: Vitrium loops, portal home, cap UX, index warnings (2026-10-29)

`SEARCH_CACHE_SCHEMA` unchanged. Migration **0026** (tutorials, above).

- **The Library is `https://lighting.ies.org/portal/ies`, never the bare root**
  (#6, #9): the root answers "WebViewer Server — You must provide a valid ID".
  Every Lens link (menus, logos, error page, emails, handbook fallback) names
  the portal, and `auth-gate.js` rewrites any root link still in circulation to
  the portal through the AuthIES hop.
- **Endless "Opening your document…" loops (#4, #7) are AuthIES-side** — branch
  `fix/vitrium-denied-loop-watermark` there: the hop pre-checks the reader at
  portal level and a recent viewer refusal (D1 auth_log), and sends a refused
  reader to `lens.ies.org/library-error.html?message=… (w29)` instead of
  minting again. Same branch: `WatermarkTokens` `_iesId_` / `_fullName_` /
  `_accessExpires_` on every authenticate (#1/#2 — Vitrium's own Users-list
  Custom Field/Expiry cannot be set in External Services mode; IES registers
  the tokens in Integration Settings). #3 (member sees "no access to any
  content") is unconfirmed: AuthIES lists the member folder's id; whether
  Vitrium 3.5 honours `FolderIds` needs the auth_log query in AuthIES CLAUDE.md.
- **"See What's New"** → `/tutorials/whats-new` (Loom 01c21f…), every version
  of the welcome window (#5).
- **Daily cap (#6):** the notice is the FIRST thing in the results (above the
  green Subscribe box). From the moment the LAST AI search is spent (search
  #20, `remaining === 0` — the server now sends `resetAt` then too) until the
  window resets, the menu's AI Guide switch is off, disabled and reads "Daily
  limit reached" (`applyGuideCap`); never saved to the account, restored to
  the saved preference at the reset; remembered across reloads in localStorage.
- **Index-health warnings explain themselves** (Dan: "best way to evaluate
  'reference chunk' and 'only % produced chunks'"): no reference chunks is a
  warning only when the stored outline HAS a References/Bibliography heading
  (named with its page — that is a reader bug for S-FX, not a re-ingest);
  low coverage lists the textless pages (`coverage_json.pagesWithoutChunks`,
  recorded from the next ingest on) as Library page links in the dashboard.
- **Received 10/30:** `261028_Tutorials.pdf` — the catalogue now mirrors it
  (24 tutorials in its five categories and ranks; new IES Lens section; the
  Transition video recorded; both user-access videos re-recorded; existing
  slugs kept). `IES Lensy Logo Angled.png` → `assets/ies-lens-angled.png`
  (128px), the "Search with IES Lens" icon in site-menu.js and on /tutorials.

### The 10/22/26 Teams notes: notes open by default, deprecate without a successor (2026-10-22)

No migration; no search-cache bump.

- **Application Task/Area Notes begin open (#1)**, dressed exactly like FROM
  THE STANDARD (bordered strip, static caret tile, Show/Hide at the far right).
  `buildNotesBlock` in index.html; the footnote-marker click still opens it.
- **Admin → Standards → Edit → "Mark as deprecated…"** for an edition IES
  withdrew with no replacement (LP-7-20). `POST /api/admin/standards/:id/deprecate
  {confirm: id}` runs `demoteStandard(env, row, null)` — the same steps the
  ingest `deprecate` disposition now calls (status + `superseded_by`,
  illuminance rows + vectors pruned, PDF → `deprecated/`). It does NOT index the
  edition into the deprecated index; that still needs an ingest job.

### The 10/16/26 Teams notes: one Guide for every tier, an outline-shaped comparison (2026-10-20)

`SEARCH_CACHE_SCHEMA` → **v24**. Migrations **0022** (`search_log.tier`) and **0023** (comp scope).

- **Non-Subscribers get the subscriber's AI Guide.** "All 3 responses should be
  the same in AI Guide (the difference being that subscribers can open anything
  it references and others can't)." The pool used to be cut to the Lighting
  Science Collection right after retrieval, so a façade question was answered
  out of LS-1 definitions and an LS bibliography entry citing RP-8-18. Dan
  guessed uncategorized or deprecated documents were leaking. They weren't:
  `liteAllowedStandards` is Active-only. Now `liteContentTypes` strips only
  `compare`, and
  retrieval, the scope check, the catalogue facts, the Guide, the rerank and the
  link maps all run on the subscriber's pool; `nonSubscriberCards` cuts the
  CARDS at the end (References, Definitions, whole-document cards; collection
  only, Definitions from anywhere). Since the pool is the same, the AI-summary
  KV key (mode + query + top-5 codes) is the same, so the text is literally the
  subscriber's. `subscriberCounts` are read off that pool, which dropped the
  second retrieval. A non-subscriber whose matches were all subscriber content
  gets "N results available to subscribers", not "No results found"
  (`noResultsGuidance` is sent only when nothing was retrieved), and the
  low-confidence banner judges the pool, not the cut-down cards. Guide links to
  a standard the reader cannot open still go through the SSO hop; Vitrium
  refuses and the custom error page offers the purchase.
- **The Guide's fold no longer cuts inside a locator (#2).** `leadSentences`
  split on every "." and printed "Section 3." / "0 and its subsections",
  "§11." / "7.2", "p." / "39". A sentence now ends at `[.!?]` + whitespace,
  not before a number, not after p./pp./Fig./Sec./No./e.g. ….
- **Comparison findings nest by their section number (#4).** `outlineItem`
  (index.html) takes the depth from a bolded or Chapter/Section/Annex-labelled
  number (7.0 → 0, 7.3 → 1, 7.3.1 → 2, deeper → 3), demotes "Chapter 7.3.1" to
  "7.3.1", and folds a repeated section into the item above it; rendered
  with 1rem per level and •/◦/▪/▫ markers, still one `<ul>`. The prompt asks
  for the same nesting.
- **Search analytics by tier (#5).** `logSearch` records the answering tier
  (anonymous, so the privacy contract holds) and the per-day chart stacks
  Subscribers / Non-Subscribers / Unknown. Only searches after 0022 carry it,
  and an administrator's preview search counts as the previewed tier.
- **Smaller:** "Cat. X" on table cards links RP-10 Table A-2
  (`CATEGORY_TABLE_URL` = RP-10-20+E2's `cxXJMG#page=29`, so a new RP-10
  edition means a new code) (#3); the welcome line under the search bar (#7);
  the welcome window keys "every login" on `signedInAt` (the cookie `iat`,
  which only a new IdP sign-in changes) instead of `sessionStorage` (#8); a
  member's window opens "Thank you for being an IES Member! …" (#9); the
  bullseye mark replaces the book icon on every Lighting Library Tools trigger
  and "Browse Lighting Library" item (#10). The Subscribe-link fix (10/15 #2)
  was already live.
- **Comp access for full IES Lens, and the Vitrium half is automatic (#6).**
  Migration **0023** adds `comp_access_grants.scope` (`documents` | `lens`)
  and `authies_error`. A `lens` row (default 7 days, no document list) is read
  by `decideFor` on every gated request (`hasActiveLensComp`, lib/comp-grants.ts)
  and sets `decision.tier = 'full'`, the invitation-tier mechanism, so it only
  ever adds and never opens the door to anyone the door refuses (lockdown
  included). Every row is pushed to AuthIES `POST /api/comp-grants`
  (bearer `COMP_GRANTS_API_SECRET`, the same value on both Workers;
  `source_ref = lens-comp-<id>`; kind `subscriber` for a Lens comp, `documents`
  with `standards.vitrium_doc_id` values otherwise). On success the row is
  stamped `vitrium_applied_by = 'authies'`, and revoke/reinstate/Retry follow
  through. Secret unset, or a standard with no Vitrium id: the row stays
  pending with the reason and "Mark applied" is still the manual route.
  Lens does NOT read AuthIES's `lighting-library-comp` cookie role: its own row
  takes effect at once, with no re-sign-in. Recipients without an IES account
  create a free one at ies.org with the same email; the grant is matched by
  email at their first sign-in, and the email says so. **Unverified:** whether
  Vitrium's `Document.DocumentId` equals the export's Doc ID that
  `vitrium_doc_id` holds — the first real document grant will show it (AuthIES
  logs `documentId`).

### The Guide may not cite from memory (Dan, 2026-10-16: "RP-33-99")

Recording a tutorial as a Non-Subscriber, Dan got "According to ANSI/IES
RP-33-99, Section 5, p. 12, exterior facade lighting …". RP-33-99 is a real
1999 IESNA document that no index holds — the only RP-33 text in the current
PDFs is "IES RP-33-14" in RP-39-19's bibliography, and RP-39 is outside the
Lighting Science Collection. The Non-Subscriber results had nothing on facades
(RP-43 is filtered out), so the 70B model filled the gap from training memory,
section and page included. `SEARCH_CACHE_SCHEMA` → **v23**.

- `dropUngroundedDesignations` (guide-links.ts), run in handleSearch on the
  English text before translation and caching: a designation is grounded when
  the text the model was shown names it (`guideGroundingSources` + query +
  facts; an EDITION only by that edition, so "RP-33-14" never vouches for
  "RP-33-99") or it resolves to a CURRENT catalogue standard (Further reading).
  Deprecated editions only on comparisons. A paragraph naming an ungrounded one
  is dropped whole (inside a list, only the item); nothing left that names a
  standard → `UNGROUNDED_FALLBACK`. Fail-soft.
- The guide prompt now forbids naming a standard, edition, section or page from
  memory, and asks for Further reading from the results.
- Known limit: a section/page attached to a GROUNDED designation is not
  verified against the outline, so a remembered "§5, p. 12" on a real current
  standard would still pass.

### The 10/15/26 Teams notes: catalogue warnings, lease links, Guest vs Member (2026-10-16)

No migration; no search-cache bump (search output is unchanged for every
existing tier).

- **Catalogue-gap warnings (#1).** `index-status` reads `vitrium_web_url`,
  `published_date` and `buy_url`; a missing Library link or publication date is
  a row warning (every status) and a `missingLibraryLink` /
  `missingPublishedDate` flag. Admin → Standards spells them out on the row and
  adds chips: No Library link, No publication date, No lease link (current,
  non-LS-1 only — a filter, not a warning: 0 of 111 have one). Production on
  the day: LS-4-20+E1 and LP-4-20+R2026 lack a link; 7 lack a date.
- **Lease link is editable (#3).** Edit has "3-year lease link (webstore)" →
  `buy_url`, `https://store.ies.org` only (a purchase link). sync-metadata's
  `col()` keeps a column it has no value for, so a hand-set link survives a
  sync. Without one, List Standards still falls back to a store search — the
  generic page the client reported. The per-product URLs are owed by the sfx
  (webstore) team.
- **Subscribe link (#2).** `https://store.ies.org/ies/subscriptions/` had
  started redirecting to "IES 2016 Annual Conference Proceedings". Every
  Subscribe link is now **`https://ies.org/products/lighting-library/`** (client,
  2026-10-16) — contents.html, site-menu.js, auth-gate.js, index.html (×5),
  bookmarks.html (×2), library-error.html and email.ts; change them together.
  The error page's footer "IES Store" link stays the store home on purpose.
- **Non-Subscriber Guest vs Member (#4).** New tier **`guest`** = an
  authenticated IES account with no membership and no subscription
  (`earnedTier` used to return `none`). Per the webstore prototype's "Digital
  Access" table it searches exactly like a member (`isNonSubscriberTier` in
  tiers.ts is the one predicate — `handleSearch`, no-results, every UI check);
  what differs is the Lighting Library: on List Standards a member ('lite')
  gets "Open in Library" + row links for the current Lighting Science
  Collection (`/api/standards` now carries `lighting_science`, from the same
  `liteAllowedStandards` search uses), a guest gets Subscribe everywhere. The
  menu reads "IES Member · no subscription" vs "No subscription".
  `requireCorpusAccess` defaults to `guest`. **This opens Non-Subscriber search
  to every IES account** once the staff-only lockdown is lifted — intended by
  the prototype, but the AI cost of the 20/day trial now applies to all of them.
  Admin preview: two buttons, "Preview as Non-Subscriber Guest" (`guest`) and
  "… Member" (`lite`); `previewTierFor` accepts both. **Vitrium does not yet
  admit members to the Lighting Science Collection** (AuthIES is
  subscription-only since 10/14), so a member's new links are refused there
  until the per-document rule ships in AuthIES.

**Same day, the webstore prototype (Webstore Prototype_261014.pdf) — Lens side:**

- **Bookmark & Share is subscriber-only.** `handleProjects` refuses every write
  (create, save, share, email, claim, edit) below tier `full` with 403
  `subscription_required`; reading, CSV export, delete, `saved-status` and the
  account-free share-link read stay open. The UI hides the controls via
  `body.tier-nonsubscriber` (index: card/passage Bookmark buttons, checkboxes,
  bulk bar; bookmarks: New/Edit/Link/Email/"Save to My Bookmarks").
- **List Standards is public and embeddable.** `GET /api/standards` (the list
  only — not `/:id`, not `/:id/outline`) skips the session gate; contents.html
  loads auth-gate with `data-public`, so a signed-out visitor (or anyone the
  staff-only lockdown refuses) sees it as a Guest — no Library links, Subscribe
  on every row, "Sign in" in place of a table of contents. `readerIsSubscriber`
  now fails closed. `/contents?embed=1` hides header and footer, and only that
  URL may be framed — by `store.ies.org`, `ies.org`, `www.ies.org`
  (`allowFramingByIes` in api.ts rewrites the asset's CSP `frame-ancestors` and
  drops X-Frame-Options; `_headers` cannot, since a second CSP header is
  intersected). Store embed: `<iframe src="https://lens.ies.org/contents?embed=1">`.
- **"Just subscribed? Refresh access"** in both profile menus (non-subscribers
  only) → `/login?returnTo=…`. The IES Lens cookie only changes on an IdP hop;
  AuthIES now re-reads live entitlements on every hop (AuthIES CLAUDE.md, "hop
  refresh"), so this one click turns a purchase into access.
- **Tailwind is vendored** at `src/frontend/vendor/tailwind/tailwindcss-3.4.17.js`
  (the exact build cdn.tailwindcss.com served on the day) and `script-src` no
  longer names a third-party host — one fewer host for corporate firewalls.

### The 10/13–10/14/26 Teams notes: scope weight, framed definitions, table cards, covers (2026-10-14)

`SEARCH_CACHE_SCHEMA` → **v21**. No migration.

- **Committee scope weighs more on concept questions (10/14 #3).** "Difference
  between luminance and illuminance" still led with RP-2 (retail).
  `isConceptQuery` (query-expander; "what is X", "difference between", "vs",
  "explain", definitions — NOT "what is the illuminance for/in …") +
  `isFoundationalCommittee` (committees.js: Nomenclature, Vision Science, Color,
  Testing Procedures, Field Measurements, Measurements and Calculations,
  Photobiology, Light and Human Health) act in three places: the rerank prompt
  makes scope the FIRST criterion naming the committees present; `curateResults`
  lifts their cards up to `SCOPE_LIFT` (4) places WITHIN each band (a
  Guide-cited card still outranks an uncited one); and the Guide receives its
  results in that lifted order (`conceptOrderForGuide`) with each result's
  authoring committee and a "lead with them" rule. Bounded on purpose —
  "slightly more".
- **The Guide frames definitions (10/14).** A FRAMING rule in
  `guideInstructions` ("In simplified terms, …", "A practical way to understand
  it is …", "… might be summarized as …; see X for the precise definition",
  "X provides a detailed explanation of how …"), backed by
  `frameOpeningDefinition` for the first sentence only (guide mode, not cited,
  not already framed).
- **RP-43 table card (10/13 #2).** (A) `Row_Ref` is stored as "Row 109", so the
  UI's "Row " prefix printed "Row Row 109" (`rowLabel`). (B) `parseHeight`
  dropped a printed "0.00 m" as "no useful height"; it is kept now. (C) the
  column notes (`footnoteMarks.columns`, DO092) render as superscripts on the
  Glare/Uplight/Controls/Spectrum cards. (D) plane cells read Maintained →
  Basis → Uniformity, no divider between the first two. Also found: the
  Controls regex missed ranges ("20% - 50%", "Off - 100%") — now read as the
  cell between the Uplight lumens and the Spectrum kelvins. **D1 was
  backfilled the same day without a re-ingest**: all 15 table standards
  re-extracted locally, matched by code with Row_Ref + lux as guards (2,780/2,780
  matched, 0 mismatches), 720 null→value fills (heights to 0, 44 Controls).
- **Compare Versions in every tools menu (10/13 #3)** — `site-menu.js` links
  `/?compare=1`, which index.html opens on load (hidden for non-subscribers).
- **Collection sort on List Standards (10/13 #4)** — groups by
  `standards.collection` (the Vitrium FOLDER) shown under the client's TAG
  names: "Recommended Practice" → Lighting Applications, "Roadway and Parking
  Facilities" → Lighting Roadways and Parking Facilities; deprecated editions
  inherit their family's current collection. RP-3-26/RP-4-26 (→ Recommended
  Practice) and TM-30-24+E1 (→ Lighting Science, its folder before the +E1
  reprint) were filled in D1 — they postdate the last export. ASHRAE-IES-90.1
  has none until IES says which tag it carries.
- **Covers for what the portal export has not reached (10/13 #5).** The cover
  is the portal's `LatestVersionId` thumbnail, which only arrives with a
  PortalDocuments export, so a dashboard-ingested standard had none. The
  dashboard now renders page 1 (pdfjs, 480px JPEG) → `POST
  …/ingest-jobs/:id/cover` → R2 `covers/<id>` → finalize sets `thumbnail_url =
  /api/covers/<id>` ONLY when empty (portal covers win; a later
  `sync-metadata --portal` overwrites). `GET /api/covers/:id` is public, like
  the portal's own Thumbnail endpoint. Rendered by hand for 90.1, RP-3-26,
  RP-4-26, TM-30-24+E1 and LP-6-25 (whose portal key 404s); 90.1 also got its
  Library link (lighting.ies.org/2AfKJz, from the client).
- **The Vitrium stall (10/13 #1) is AuthIES-side** — a redirect loop between
  Vitrium's authenticate webhook and `/sp/vitrium/sso`, ~35–45 s, caused by a
  stale KV `person:` read cached at Vitrium's edge location. Fixed in AuthIES
  (the SSO token carries its minting session id, migration 0002 there).

**Second batch, same day (10/14 notes)** — `SEARCH_CACHE_SCHEMA` → **v22**.

- **The Guide's links cover everything it names** (`src/lib/guide-links.ts`,
  `linkGuideMentions` in search.ts). Every designation in the prose resolves
  against the D1 catalogue — "RP-8-25" → RP-8-25+E2, bare "RP-8" → the Active
  edition, "LS-1-25" → LS-1 via `full_designation`, a Further-reading standard
  outside the results — and the named standards' indexed OUTLINES join the
  section map (before, only comparisons got outline sections). Each form the
  prose used is an alias key in both maps, because the UI attributes a locator
  to the designation before it. A family never resolves to a Deprecated
  edition, and "RP-27" never to RP-27.1.
- **Admin → Standards → Edit** (`/api/admin/standards/:id`, in staff-ingest.ts):
  PATCH the Library link (lighting.ies.org/ies.org hosts only), publication date
  (real, not future) and collection; DELETE `{confirm: id}` removes the standard
  entirely via `deleteStandardCompletely` — the same function the ingest
  "delete" disposition now uses: vectors from BOTH indexes, application rows +
  vectors, `superseded_by` pointers nulled, the row, and R2 `standards/`,
  `deprecated/` and `covers/`. LS-1 is undeletable (definitions anchor).
  Finalize now copies a replaced edition's collection onto the new one.
- **List Standards has the search page's sidebar** — docked open ≥1280px
  (below the sticky header, not over the logo), floating Sort/Filter trigger
  narrower; Sort as before; Filter = Collection / Publication Type / Technical
  Committee checkbox lists with counts and "Only", applied live, also to the
  CSV. The empty collection reads "Uncategorized"; a standard with none
  borrows its family's. Cards no longer collapse on a phone.
- **"Preview as Non-Subscriber"** for administrators (auth-gate.js pill;
  `lens_preview_tier=lite` cookie; `previewTierFor` in session.ts honours it for
  `decision.admin` only and can only LOWER the tier). Lens only — Vitrium access
  is decided by AuthIES on the real account. A previewing admin is metered by
  the daily cap like any Non-Subscriber.
- `sciNotate` un-glues "Ehover" (RP-11 p. 67 note 12) — "over/under/…" joined
  the function-word list.
- **Data, 2026-10-14:** dates filled from each PDF's ANSI approval line
  (approximate — the portal's PublishDate is the later release date): RP-3-26,
  RP-4-26 → 2026-06-26; LP-10-26, LP-12-26, RP-27-26 → 2026-04-13; RP-27.3-07 →
  2007-05-17; RP-3-20+E1 → 2020-07-23 (its portal record says 2030 — a typo; same
  release day as RP-4-20+E1). Collections: LS-1, LS-4-20+E1, RP-27-26 →
  Lighting Science; LP-10-26, LP-12-26 → Lighting Practice. **RP-8-25+E1 is
  still to delete** (use the new button — the deprecated-index vector delete
  was only partly applied by hand). RP-3-26, LP-10-26, LP-12-26, LS-4-20+E1 and
  RP-27-26 still have no Library link — staff can set them in Edit.

### The 10/09/26 Teams notes: non-subscriber surfaces, per-account bookmarks, the Library hop, committee scopes (2026-10-13)

`SEARCH_CACHE_SCHEMA` → **v20**. Migration **0021** (`projects.owner_email`).

- **Bookmarks were NOT isolated (#1E) — fixed.** Every caller sent the Phase 1
  placeholder `user_id = 1`, so all readers shared one pool (and the per-id
  routes checked no owner at all). Collections are now owned by the ies_auth
  email (`owner_email`, migration 0021 backfills the six pre-existing rows to
  dozminkowski@ies.org); `handleProjects` requires a session, checks ownership
  once for any `/api/projects/:id…` path (a stranger's id is a 404), lists,
  creates, claims and answers saved-status by owner. Only `GET
  /api/projects/shared/:token` stays account-free (DO52). The staff bearer has
  no bookmarks (401). `user_id` is now meaningless; clients still send it.
- **Definitions vanished for non-subscribers (#1F)** because they hang off
  `LS-1-25`, which no Vitrium folder holds; `restrictToStandards` now always
  keeps `resultType === 'definition'` (the glossary is public on ies.org).
- **Subscriber-view counts (#1C).** For tier `lite`, handleSearch runs a second
  retrieval over the whole corpus with all four kinds IN PARALLEL and returns
  only `subscriberCounts` (bucketed by `countContentKinds`, mirroring the UI) —
  no results, so nothing reaches cards or the Guide. The UI shows those counts
  beside every Contents checkbox (padlocked ones included) for a lite reader.
  Document Body now carries the padlock like Illuminance Tables, and "Only" is
  hidden on locked kinds (it would have selected nothing).
- **Green banner (#1B/#1E1).** "You are searching the Lighting Science
  Collection" is gone; the Subscribe line is followed by the client's
  subscriber sentence. Before a search it stays above the footer; once results
  render, `#lite-banner-top` (immediately above the AI Guide) takes over
  (`paintLiteBanners`). Bookmarks shows the same box with its own second line.
  `LITE_NOTICE` (tiers.ts) carries the new copy.
- **List Standards (#1D1):** a Non-Subscriber's orange button reads "Subscribe"
  (→ store subscriptions page) and table rows are not Library links; LS-1 stays
  open. Admin → Users tier labels read Subscriber / Non-Subscriber (#1A).
- **Vitrium let a non-member open everything (#1D) — AuthIES, built, NOT
  switched on.** The webhook gate is `VITRIUM_REQUIRE_MEMBERSHIP="off"` in every
  environment, and even "on" it asks for membership, not subscription. AuthIES
  `lib/entitlements.ts` gained `VITRIUM_ACCESS` (`subscription` | `membership`
  | `off`, wins over the legacy var) and `vitriumAdmits` (staff roles and
  `VITRIUM_SUBSCRIBER_ROLES`, default `lighting-library-full-access,tc-chair`).
  Measured before flipping (30 days of `token_issued`): 11 subscribers/staff
  (2,292 grants), 2 members-only, 2 neither. Setting
  `VITRIUM_ACCESS="subscription"` on AuthIES production is the client's call.
- **First click loses `#page=N` (#2).** Vitrium's SSO-fail redirect sends the
  content URL with its query stripped and, being a fragment, never `#page`
  (sometimes no URL → portal home); the second click works because the viewer
  session exists. `auth-gate.js` now rewrites a click on any lighting.ies.org
  document link to `<IdP>/sp/vitrium/sso?returnUrl=<link>` (URL from
  `/api/auth/me` `libraryHopUrl`), so AuthIES mints the token first and sends
  the browser to `CODE?iesToken=…#page=N`. Kill switch
  `LENSY_LIBRARY_SSO_HOP="off"`. **Needs a live first-click test** after deploy
  (fresh browser, no Vitrium session).
- **Committee scopes for curation (#3).** `scripts/sync-committee-scopes.js`
  (read-only Wicket `/groups`, type `technical`, active, Description) writes
  `src/config/committee-scopes.json` (40 committees, synced 2026-10-13);
  `committeeScope()` joins any spelling of a committee name; the curation
  rerank prompt names each result's committee and lists the pool's scopes,
  with a rule that "what does X mean / how do X and Y differ" belongs to the
  nomenclature/measurement/science committees. Curation only — needs the Guide
  on, and Guide-cited cards still lead. Re-run the script when IES edits scopes
  (env: AuthIES's production REST pair `WICKET_API_USER_UUID`/`WICKET_API_SECRET`).

### The 10/06/26 Teams notes: ranges, the exterior default, and catalogue gaps (2026-10-09)

`SEARCH_CACHE_SCHEMA` → **v19**. No migration.

- **RP-43 lower/upper limits are one row with a range (#1).** All 226 RP-43-25
  rows are limit rows; within a pair only the lux values differ (measured over
  100 pairs). `src/lib/limit-ranges.ts` merges each complete pair into the
  better-ranked half: planes gain `luxMax`/`fcMax`, the "Lower/Upper limit
  (avg.)" level leaves the hierarchy (so the zones fall into ONE tabbed card),
  and `application.limitRange` records both codes. A half whose partner missed
  the pool is completed from D1 (`mergeLimitRanges`, step 7b of
  `runSingleSearch`, fail-soft); a lone half with no partner stays as it was.
  The card prints "2–4 lx" under a "Lower–Upper Limit" label. `applyUnits`
  strips the maxima with their unit.
- **Class/LZ tabs keep "From the Standard" (#1).** Each tab de-duplicates
  passages against its own copy of the card's seen-set; the shared set let the
  first tab claim every passage.
- **RP-43 is the default for exterior questions (#6).** `isExteriorQuery`
  gates a probe shaped like RP-10's (step 3d: current RP-43 edition, admitted
  within 0.12 of the best application match, ≥0.55, up to 16 rows) and a
  CATALOGUE FACT telling the Guide to lead with RP-43 unless an
  application-specific standard in the results explicitly covers the exterior
  application. "exterior of" / "building exterior" / "storefront" expand to
  façade vocabulary — without it "exterior of a downtown store" never reached
  RP-43's Façades rows (RP-47 Landscape and RP-2 retail led).
- **Documents group counts (#4)** show the number of distinct entries in the
  results (or the narrowed subset), not the old always-"(0)". The FILTER badge
  still counts applied narrowings only.
- **The compact search bar sticks under the MEASURED header (#5)**
  (`--header-h`, ResizeObserver) — the hard-coded 61px predated the taller logo.
- **Catalogue (#8/#9).** TM-30-24+E1 never got a link/cover because Vitrium
  titles it "TM-30-24": `sync-metadata.js` now falls back from an exact id to
  the newest `+E#` printing for CURRENT export rows (deprecated rows match
  exactly or not at all). LP-6-25's stored cover key 404s (a new Vitrium
  version since the 2026-08-24 portal snapshot) and RP-4-26 is not in that
  snapshot — both need a fresh PortalDocuments export (the endpoint is 403
  without a portal session). LS-1 → IES Nomenclature Committee + the client's
  Vitrium placeholder `https://lighting.ies.org/d6VY6j` (Definition cards keep
  ies.org/standards/definitions — hard-coded in the card). The "↗" after
  fallback committee links on List Standards is gone. The committee registry
  now reads "Lighting for the Aged and the Partially Sighted Committee", and all
  three RP-28 rows carry that name (RP-28-25 said "Seniors", which matched no
  registry entry).

### Logos and favicon, 2026 artwork (Teams notes 10/05–10/06/26)

- **Which top-left logo is which.** IES Lens pages (search, Bookmarks) carry
  "Search with IES Lens" (`assets/ies-lens-logo.png`); Lighting Library pages
  (List Standards, Tutorials, the Vitrium error page) carry the Lighting Library
  logo. #1 (Lens top-left on the search page, no hero logo) was already live;
  #2 is read as the Lighting Library pages, since #1 and #2 came in one message.
- **Lighting Library logo = the 2026 artwork with ™**:
  `assets/ies-lighting-library-2026.png` (light backgrounds) and
  `…-2026-neg.png` (white lettering — used in the dark band every email opens
  with, `emailBanner()` in `src/lib/email.ts`, absolute lens.ies.org URL). The
  old `ies-lighting-library-horizontal.png` is deleted. Sources (2018×989) live
  in `pdfs/Others/`; the web copies are 768×376 with the same padding.
- **Favicon** = the Lighting Library mark, cropped to the circle:
  `/favicon.ico` (16+32), `/favicon-32.png`, `/favicon-192.png`,
  `/apple-touch-icon.png` (white background), linked from every page's `<head>`.

### The 260928–261002 Teams notes: IES Lens identity, lens.ies.org, and a lot of chrome (2026-10-05)

Deployed 2026-10-05; `SEARCH_CACHE_SCHEMA` → **v18**. No migration in Lensy.

- **lens.ies.org is live and canonical.** `LENSY_CANONICAL_HOST = "lens.ies.org"`;
  every other production host 301s (308 for non-GET) with path + query kept.
  That needed `[assets] run_worker_first = true` + `binding = "ASSETS"`:
  static assets are otherwise served BEFORE the Worker, so only /api/* would
  redirect. api.ts hands every non-/api path to `env.ASSETS.fetch` at the end
  of the router; `_headers` and html_handling behave as before (checked live).
  AuthIES `lensy` SP allows both origins (re-seeded 2026-09-30).
- **Identity + voice (9/30 DO#3).** `src/lib/product.ts` holds the client's
  product definitions (`pdfs/Others/Lens definitions.pdf`, "Version 1 for
  review") — fed to the Guide's system prompt, to the FAQ on /tutorials, and to
  the canned answer for a question ABOUT the product (`isProductQuestion`:
  "what are you?", "what is IES Lens?"), returned before the cache with no
  model call and `productAnswer: true`. The prompt now writes in the third
  person and never calls the product "Lensy".
- **No "contact Standards@ies.org" anywhere (9/30 DO#4).** Prompts, no-results
  button, footers, emails, auth gate and the Vitrium error page point at the
  IES contact form `https://ies.org/contact-us/` (`SUPPORT_FORM_URL`) — it has
  a "The Lighting Library" department. Same URL is "Share feedback" (9/29 DO#3).
- **Searches about specific things.** A deprecated edition named exactly
  ("RP-43-22", "LP-2-20") returns the CURRENT card first, then the deprecated
  card, and the Guide card carries a fixed catalogue note
  (`deprecatedLookupNote`, shown even with the Guide off). "Handbook" queries
  get a banner (`isHandbookQuery`; link from the `HANDBOOK_URL` var — unset, so
  the portal home until IES sends the WebViewer link); a BARE handbook query
  gets no cards and no Guide. Symbols typed without subscripts are expanded
  case-sensitively (`SYMBOL_GLOSSARY` in query-expander: Rf, Rg, Ev, Eh, Duv…;
  "EV" and "rf" untouched) and a definition printed "Fidelity Index (Rf)" is an
  exact term hit. RP-10 rows are probed per search (`currentCommonApplicationsStandard`,
  admitted within 0.08 of the best application score, ≥0.6) and an RP-1
  illuminance answer always ends with the client's RP-10 sentence (`rp1IlluminanceNote`).
- **Comparisons.** Excerpts reach the prompt at 520 chars (was 320), 24 results,
  more current-edition passages incl. ONE PER CHAPTER of the indexed outline
  (`COMPARISON_CHAPTER_PROBES`), word/finding minimums, and `mergedFrom`
  (deprecated standards of OTHER families superseded by the current one —
  RP-43-25 ← LP-2-20, LP-11-20) named in prompt, advisory and fallback.
  Locators link: bare bold section numbers, "Chapter N", any page (front link
  + #page=N), resolved from each edition's outline (`withOutlineSectionLinks`).
  **Measured limit:** RP-43 went 8 → 11 findings but stays ~550 words — the
  70B model's own length habit; a per-chapter two-pass generation is the next
  step if the client wants more.
- **Cards.** "From the Standard" never holds table content (table/general_notes
  chunks, table-like text, the row's own page). Each passage has its own
  Bookmark (`passageBookmarkButton`, same save flow). Class of Play / Lighting
  Zone variants of one application merge into ONE card with tabs, wherever
  they rank (`variantGroupKey`, tab label = the printed level, e.g. "LZ3 (and
  LZ4 curfew)") — supersedes DO090's filters. `sciNotate` restores E_v/E_h and
  un-glues "Evin" → "E_v in" (notes included).
- **Chrome.** IES Lens logo top-left on the search page (hero logo gone),
  Lighting Library logo (→ lighting.ies.org) on List Standards, bigger Lens logo
  on Bookmarks; "Lighting Library Tools" with Tutorials + FAQ; one profile menu
  on all three pages (List Standards and Bookmarks render it from
  `utils/site-menu.js`): email, "Subscribed until …" (cookie field
  `subscriptionExpiresAt` from AuthIES — not live yet), Subscribe, AI Guide with
  an on/off switch, Preferred units SI/USCS (DO091, `user_preferences.units`,
  display-only swap), My Bookmarks "(this page)", Share feedback, Sign out, Log
  in for an anonymous share visitor. "Only" on Contents and Publication Type.
  List Standards subtitle per 9/29 DO#2, "Lease Standard" (was Add to Cart).
  Bookmark collections editable after creation; "Reference" is the default type
  (collection_type only — project_type keeps its 4-value CHECK).
- **LS-1 (D1, 2026-10-05):** title "Lighting Science: Nomenclature and
  Definitions…", link https://ies.org/standards/definitions/, cover
  `/assets/ls-1-cover.png`, no ToC, no Lease button.
- **Lighting Science by tag.** `sync-metadata.js --portal` reads Vitrium tags;
  a doc tagged Current + "Lighting Science" gets "… · Lighting Science
  Collection" appended to `collection`, and `liteAllowedStandards` prefers that
  marker over the folder name once any document carries it.
- **TC chairs (DO111):** `tc-chair` added to `LENSY_SUBSCRIBER_ROLES`; inert
  until AuthIES branch `feat/tc-roles-subscription-expiry` (TC role + subscription
  end date sync, `TC_ROLE_SYNC` off by default, Wicket field names to verify in
  dry-run) is merged and deployed.
- **Not changed, explained instead:** the "page link opened the portal home"
  report (9/30 DO#5) — 2 of the last 400 Vitrium SSO hops arrived without a
  return URL and defaulted to the portal home (AuthIES auth_log,
  `returnUrlDefaulted`). Candidate fix: route Library links through the AuthIES
  hop with an explicit returnUrl; needs a staging test before it touches every link.

### The 260923–260928 Teams notes: a comparison needs a standard, and 18 standards had no references (2026-09-30)

The client switched from curated batches to short daily Teams notes. Five days'
worth, deployed 2026-09-30; `SEARCH_CACHE_SCHEMA` → **v17**. No migration.

- **"Difference between illuminance and luminance" was answered as an "AI
  Document Comparison" of RP-2-20 (9/28 DO#3).** `VERSION_COMPARE_PATTERNS`
  includes "difference between" and "compared to", so the phrasing alone made
  the search a version comparison of NO standard; `comparisonFamily` found
  none, and the fallback ("first non-deprecated result") named whichever
  standard ranked first as "the current edition". `hasComparisonIntent` now
  requires the phrasing AND a named family (`namedStandardFamily`), or the
  Compare Versions pill — one rule, used by handleSearch and by the front-matter
  filter inside `runSingleSearch`. "What changed in the latest sports lighting
  standard" is therefore a question now, not a comparison; that is the right
  failure, since a comparison with no family produced garbage anyway.
- **18 current standards had "no reference chunks" (9/28 DO#1) — three ingest
  bugs, all in how a References list is READ, none in the PDFs.** Measured
  with the local copies: (1) TM-30-24 numbers its bibliography Vancouver-style,
  "1 Houser KW, …" with no period, which `looksLikeFormalReference` refused
  (it starts with a digit, so neither the numbered nor the author test matched)
  and which the chunker's own `SECTION_RE` read as a HEADING when the first
  line carried no comma or year ("3 Royer MP. What is the Reference?…") — so
  the run ENDED at entry 3 and every later entry became body text under §4,
  §11, §24. The chunker now tracks the running entry number (`lastRefNumber`,
  a jump of ≤3 allowed) and a line continuing the count is an entry, never a
  heading; `BARE_NUMBERED_AUTHOR_RE` admits the bare-number form when a year is
  present. (2) TM-25-20 lists each normative reference as a SUB-HEADING of
  "2.0 Normative References" ("2.1 ANSI/IES LS-1-22"); direct children of the
  References chapter are now entries (`refChapter`). (3) LM-40-20 heads its
  list "INFORMATIVE REFERENCE LIST", and TM-30 has an un-numbered "ADDITIONAL
  READING"; `REFERENCES_HEADING_RE` accepts both, and a lowercase "reference"
  (a TM-30 table cell) no longer opens a run. Before → after on the local
  copies: TM-30-24 0 → 122, RP-29-25 0 → 115, LP-10-20 1 → 54, TM-40-24
  0 → 43, RP-47-23 0 → 26, LM-77-20 4 → 26, LS-3-20 0 → 21, TM-25-20 0 → 5.
  **Re-ingested the same day** from the production PDFs (R2 copies; five whose
  R2 object was missing from the repo's copy with `--id`), RP-4-26 and
  TM-30-24+E1 included — the fix is in the Node chunker, so the dashboard's
  next upload gets it too.
- **LP-2-20 and LP-11-20 are Deprecated, replaced by RP-43-25 (9/23 DO#3).**
  D1 flipped the same day (status + `superseded_by`), PDFs moved to
  `pdfs/Deprecated Standards/`, both re-ingested into the DEPRECATED index. The
  "inform users in AI Guide" half is `collectSupersessionContext` in search.ts,
  data-driven from `superseded_by` so it is not hardcoded to these two: (a) a
  deprecated designation the QUERY names whose family has no current edition
  → a banner + a Guide fact naming the successor; (b) a standard IN THE RESULTS
  that supersedes editions of OTHER families (RP-43-25 ← LP-2-20, LP-11-20;
  same-family predecessors are ordinary edition history) → a Guide fact that
  their content was merged into it, and a banner when the query did not name
  them. Facts reach the prompt as a `CATALOGUE FACTS` block (`facts` in
  `AIRequestOptions`); the payload carries `supersessionNotices`. Also:
  `resolveSuccessorEdition` makes "what's new in LP-2?" compare LP-2-20
  against RP-43-25, and a bare "LP-2-20" lookup answers with the RP-43-25 card.
- **Non-subscribers get the AI Guide, Reference and Definition cards only
  (Teams "#2 Welcome copy").** `LITE_BLOCKED_FILTERS` gained `body`, but
  `liteContentTypes` deliberately KEEPS body for retrieval: the passages ground
  the Guide (and the whole-document lookup is gated on them); `handleSearch`
  strips `resultType === 'excerpt'` from the response after the Guide ran and
  the link maps were built. A whole-document card survives ("you may search
  for standards"). The UI padlocks Documents and falls back to
  Definitions+References when nothing is selected. Flagged to the client: the
  welcome copy's "share bookmarks" is still not gated.
- **Joint standards can be uploaded (9/28 DO#2B).** "ANSI/ASHRAE/IES
  90.1-2025" fails every IES-shaped regex; `STANDARD_ID_RE` moved to
  `src/lib/standard-id.js` and admits up to three letter segments, and
  `normalizeStandardIdInput` turns the printed joint form into the id form
  **`ASHRAE-IES-90.1-2025`** (the ANSI approval prefix dropped exactly as in
  "ANSI/IES RP-1-24" → "RP-1-24"; a slash cannot travel in R2 keys and URL
  segments). `deriveStandardId` reads "ANSI_ASHRAE_IES 90.1-2025.pdf" the same
  way; `inferFullDesignation` prints it back as "ANSI/ASHRAE/IES 90.1-2025".
  Untested against the real cover (no file yet) — the cover reader's
  `DESIGNATION_LINE_RE` expects an IES series prefix, so the full designation
  will likely come from `inferFullDesignation`, which is what it is for.
- **lens.ies.org (9/25 DO#1) is prepared, not cut over.** A second custom
  domain route in wrangler.toml, `LENSY_CANONICAL_HOST` (unset today) that
  makes every other production host 301/308 to it (`canonicalRedirect` in
  api.ts; staging, localhost and workers.dev exempt), `lens-staging.ies.org`
  recognized as a staging host, both origins allowed on the `lensy` SP in
  AuthIES `scripts/seed-sps.ts` (needs a re-seed), and the email footers now
  say "Sent by IES Lens" instead of naming the host. The four-step order is in
  wrangler.toml beside the route. `FROM_ADDRESS` stays noreply@lensy.ies.org
  until Email Sending onboards the new subdomain; the /embed snippets and the
  Vitrium error-page URL keep working through the redirect.
- **Smaller items.** Header logo 72/84px with py-1.5 (9/23 DO#1, "25% shorter
  than the IES Lens height"); "Browse Lighting Library" everywhere (9/25 DO#2);
  "Display as Table (includes deprecated standards)" and switching it on moves
  the sort to Designation (9/23 DO#2); every current standard on List Standards
  has an **Add to Cart** button (9/25 DO#3) — `buy_url` when synced (0 of 111
  today), else a store search for the designation, since the export has never
  carried the store URL; every "Buy" is now "Add to Cart" (9/25 DO#5: only
  Subscribe and the 3-year lease exist), the error page says "3-year lease"
  instead of "document loan"; LS-1 prints as **ANSI/IES LS-1-25** (D1) and has
  no table of contents (9/25 DO#4 — its Library link and the LS-1.png thumbnail
  are still owed by the client: the portal export has no LS-1-25 row);
  `/tutorials` (`src/frontend/tutorials.html`, public, Loom embeds via a new
  `frame-src`) is the table-of-contents page the welcome window's "Tutorials"
  button opens, filled in by editing its `TUTORIALS` array — the other two
  welcome buttons still await their Loom URLs.
- **Answered rather than built (see the 2026-09-30 reply):** TC member/chair
  auto-entitlements from Wicket groups (feasible in AuthIES's membership sync;
  the $174 discount is a webstore matter), the Lighting Science access options
  A/B/C (B is the programmatic one — per-document authorization in AuthIES's
  Vitrium webhook, tag-driven), and why the trial's "share bookmarks" promise
  is not enforced.

### The 260917 round: the product is "IES Lens", and the trial has a meter (DO999, DO107–DO112)

The client's 2026-09-17 notes (`pdfs/Others/260917_Lensey Feedback.pdf`, ten
pages). Deployed 2026-09-18 with migrations **0019** and **0020**.

- **DO111 — the name.** "'Lensy' will likely need to release as 'IES Lens' for
  trademark purposes … NOW: use 'IES Lens' only." Every user-visible string was
  renamed; **nothing else was**. The domain stays `lensy.ies.org` (the client
  said so), and so do `LENSY_*` env vars, the `lensy:auth` event, element ids,
  CSS classes, localStorage keys, the `LensyAPI` global and the worker name —
  renaming those is a data/config migration that buys no reader anything. Code
  COMMENTS also keep the old name where they quote the client or narrate
  history, so this file's vocabulary still resolves. The rename script skipped
  comment lines for exactly that reason. Profile menus now name the
  SUBSCRIPTION, never the tool: `Lighting Library` for a subscriber,
  `No subscription` otherwise.
- **DO999 — the tier policy changed shape, not just wording.** "No more
  LensyLite": one product, one logo, and the tier is described as
  Subscriber / Non-Subscriber. The substantive change is that **the AI Guide is
  no longer locked for non-subscribers** — `LITE_BLOCKED_FILTERS` is now
  `['tables','compare']` — because the client's own cap copy ("then AI is
  disabled", "you have exceeded your trial AI search limit") only makes sense if
  the trial exists. That also **settles the interpretation flagged in
  search-cap.ts**: past 20 searches the AI stops and the SEARCH KEEPS WORKING,
  where it used to answer 429. `handleSearch` was indeed the single place to
  change, as that comment predicted; `decideSearchQuota` and its tests are
  untouched, only the consequence of `allowed:false` moved. The response carries
  `searchCap {used, cap, remaining, aiDisabled, resetAt}` outside the shared
  cache (personal state), and `aiGuideSuppressed: 'daily_cap'`.
  **Cost note:** every non-subscriber now gets up to 20 Guide generations +
  reranks a day where they previously got none.
- **DO999 — the welcome window.** Subscribers see it for their first five
  logins, non-subscribers every login "until they become a subscriber". "Login"
  is read as *first page load of a browser session* (`sessionStorage`), because
  the page has no sign-in event of its own — the cookie is minted at the IdP and
  simply arrives. The five-times allowance is additionally counted per ACCOUNT
  (`user_preferences.welcome_seen`, no migration — 0014 was built as a JSON blob
  for exactly this), so a second machine does not restart the five. A failed
  preferences read treats the allowance as SPENT rather than greeting a
  returning subscriber on every login. The three buttons (See What's New / Video
  Overview / Tutorials) point at pages IES is still producing, so `WELCOME_LINKS`
  holds nulls and renders them disabled — filling them in is one line.
- **DO107/108/109 — branding.** Palette: banner `#F6F6F6`, page `#F6F6F6`
  (`#FBF3DF` on /contents and /bookmarks), footer `#FBF3DF` (`#F6F6F6` on those
  two), cards white, nav `#84898F` inactive → `#30363D` active, and every orange
  button `#FFAA00`. **`#FFAA00` is a separate `action` token, not a
  redefinition of `brand-primary`**: brand-primary is also the LINK colour, and
  #FFAA00 as text on white is 1.9:1. For the same reason `action` only ever
  pairs with `action-ink` (#30363D) — white on #FFAA00 is 2.1:1 and fails, dark
  is 8.9:1 and passes. The banner stopped being dark, so every white nav colour
  had to move with it. Logos live at `src/frontend/assets/`; both were
  **extracted from the client's feedback PDF** at its embedded resolution
  (790×346 and 683×335, alpha intact) — ask marketing for the originals before
  any print use.
- **DO109 — `/projects` became `/bookmarks`.** `projects.html` → `bookmarks.html`,
  and the old path is a stub that **preserves the query string in JS**, because
  collection share links already in circulation are `/projects.html?share=<token>`
  and a meta-refresh would drop the token. `claimUrl` and the share `path` in
  api.ts now mint `/bookmarks?share=`.
- **DO112 — publication dates, sorts and a table view** on List Standards, plus
  **migration 0019** (`standards.published_date`). The source is the portal's
  `PublishDate` (271/278), synced by `sync-metadata.js`. **It contains
  data-entry errors**: RP-3-20+E1 says 2030-07-23 and LP-4-20 says 2029-01-31,
  which without a guard would top "Newest first" AND claim a place in the
  "Most Recent (past 6 months)" band. A PublishDate later than the sync date is
  stored as NULL and counted in the console; those standards fall back to the
  edition year off the designation, sorted as mid-year and never admitted to the
  Most Recent band. Reaffirmed printings legitimately publishing after their
  designation year (LS-6-20+E1 (R2025) → 2025) are correct and kept. Measured
  after the live sync: **107 of 111 Active standards carry a date**, newest
  2026-05-27. "My Most Viewed" renders **disabled with a reason** — it needs
  per-reader Vitrium read counts, which we cannot get; `search_events` records
  IES Lens card opens, which is a different question.
- **DO110 — comp access** is a RECORD and a queue, not a permission
  (migration 0020 `comp_access_grants`, `src/workers/comp-access.ts`, a "Comp
  access" tab). Same contract as the device-reset queue: IES Lens validates the
  documents, computes the 90-day window, emails each recipient the list with a
  branded deep link per standard, and staff mark it applied after doing the real
  grant in Vitrium. **Two separate things block automating it**, and the second
  is the surprising one: Vitrium's API answers 403 to support@ies.org (pending
  with their rep), AND **the client's proposed "90-day document comp" GROUP
  cannot exist** — in Vitrium External Services mode there are no groups;
  access is decided per document by AuthIES's authorization response. The real
  seam is a per-person, per-document, date-bounded entitlement in AuthIES, not
  a group in Vitrium.

**What the client still owes:** the original logo files; URLs for the three
welcome buttons; a correction to the two portal PublishDate rows; and a decision
on the Vitrium mechanism above. **Flagged back to them:** the non-subscriber
welcome copy promises that subscribing unlocks "unlimited results" and "share
bookmarks", neither of which is enforced today — the explicit numbered rules
were implemented, the marketing list was not.

### A welcome panel for the Vitrium portal (client, 2026-09-18)

"Are we able to add a floating window (or pop-up or equivalent) for the Content
Portal? We're looking for a way to guide users to IES Lens and tutorials when
they first land in Vitrium." `/embed` now carries TWO snippets for Portal
Settings → Portal Header: the DO076 search box, and a new welcome panel.

**The panel dismisses without JavaScript** — a hidden checkbox plus a `<label>`,
not a click handler — because that header field may strip `<script>`, which is
the same reason the search box is inline-styled throughout. It does need the
`<style>` block: the close behaviour is a sibling selector (`:checked ~`), which
no inline `style=` attribute can express. So the degradation ladder is: style +
script → floating, dismissible, stays dismissed; style only → dismissible per
visit; neither → use the search box, which needs no stylesheet at all.
**Only JavaScript can remember a choice between page loads**, so the persistence
script is deliberately separate and deletable rather than load-bearing. An
iframe remains impossible (`frame-ancestors 'none'`).

### Staff-only lockdown switch (2026-10-08)

"Leave access to staff and admin only — nobody else gets in for now, or an
option in the dashboard to turn it on and off." `src/lib/access-mode.ts`;
the switch is at the top of /admin → Users (`GET|POST /api/admin/access-mode`).

- **`staff_only`** admits only IdP `administrator`s and invite rows with role
  `admin` or `staff` (`STAFF_INVITE_ROLES`); everyone else — members,
  subscribers, `guest` invites, visitors — gets 403 `staff_only` from both gates
  and `/api/auth/me`, and the auth gate says "IES Lens is currently open to IES
  staff only". Revoked/expired rows still deny first. The anonymous shared-
  collection read (DO52) needs a session too while it is on.
- **Storage:** KV `access-mode:<prod|stg>` (scoped like session seats, so staging
  toggles apart), read with `cacheTtl: 60` per gated request → a change takes up
  to ~1 min. No KV record → `LENSY_ACCESS_MODE` var (wrangler.toml ships
  `"staff_only"`) → `open`. A KV read error keeps the var's default rather than
  reopening — unlike the session cap, this is an access boundary.
- Untouched: the staff bearer (never reaches decideAccess), the public Vitrium
  error-page endpoints (`/api/library/*`), `/api/events`.

### Admin rights are `invited_users.role = 'admin'`, not 'staff'

`decideAccess` in `src/lib/sso.ts` reads `admin: idpAdmin || row.role === 'admin'`.
A row with role `'staff'` is NOT an administrator and cannot open /admin — the
role column decides admin rights and nothing else (the tier is its own column
since migration 0012). Zoe Milgram (`zmilgram@ies.org`) was moved staff → admin
on 2026-09-18 at the client's request; the other way to grant it is the IdP's
own `administrator` role, which is broader (it applies to every SP on the shared
cookie), so the invite row is the narrower instrument and the one to prefer.
Staff can do this themselves in /admin → Users → Edit → Role.

### /admin is THE staff page — one dashboard, seven tabs (2026-09-11)

`/admin` (`src/frontend/admin/index.html`, served by Workers assets' default
html_handling) is the ONLY staff page: the former /admin/users and
/admin/standards live inside it as tabs, and those two files are now redirect
stubs to `/admin#users` / `/admin#standards` so old bookmarks keep working.
The header nav carries only "Search" — every staff area is a tab. Same gate
shape as before: `auth-gate.js data-require-admin` as UX gate,
`requireAdminAccess` on every API. Seven hash-routed tabs, each lazy-loaded on
first open:

- **Overview** — stat cards from `index-status?verify=0`, `/api/admin/users`
  counts, the reset queue, `analytics?days=7`, plus the last ingest runs and a
  warnings digest; each card deep-links to its tab.
- **Users** — the invited-users dashboard, ported intact (same endpoints,
  ids prefixed `u-*` to coexist with the other tabs).
- **Standards** — the staff-ingest dashboard, ported intact as its own
  `<script type="module">` (pdfjs import needs module scope; its entry points
  hang on `window` for the tab loader and inline handlers). The upload →
  parse → index → disposition pipeline is byte-for-byte the STAFF_INGEST flow.
- **Search analytics** — `GET /api/admin/analytics?days=` (admin.ts):
  SQL-side aggregates of `search_log` + `search_events` — per-day counts
  (zero-filled bars in the UI), top queries grouped case-insensitively,
  zero-result queries as the corpus-gap signal, events by type, most-opened
  standards. Raw rows remain CSV-export territory; each table fails soft to
  zeros + a note (missing-migration posture of the CSV handlers), and the days
  window is clamped 1–365 and bound as a `datetime()` modifier, never SQL text.
- **Device resets** — `GET /api/admin/device-resets` (JSON sibling of the
  CSV export, same filters, plus per-status counts) renders the queue with
  Mark done / Dismiss / Reopen over the existing POST; "resolved by" is
  remembered in localStorage, and the UI repeats that the actual reset is
  Vitrium's "Clear Use" — the queue is bookkeeping. The tab wears a red badge
  with the count of new requests.
- **Index health** — `/api/admin/index-status` with the Vectorize spot-check
  as an opt-in checkbox (default `verify=0`, since the spot-check is a
  per-standard Vectorize call), a warnings-only toggle and a text filter.
- **Maintenance** — flush-cache and the read-only orphan scan as buttons
  (deletion stays script-driven; deliberately NO delete button — see the LS-1
  incident above), the three CSV exports, and runbook pointers.

Tests: `src/workers/admin.test.js`.

### standards.collection is synced from the Vitrium folder path (2026-09-11)

`sync-metadata.js` now derives `collection` from the export's Folder Path leaf
("Main Folder/IES Lighting Library/Lighting Science" → "Lighting Science")
when the export carries no explicit Collection column (an explicit column
still wins; the deprecated archive and container folders yield null). Run
against production the same day: 111 Active standards now carry a collection,
and **LensyLite's corpus went from the 8 LS-prefix standards to the 16 Active
members of the Lighting Science folder** (LS series + RP-27.1 + TM-18/24/30/
34/37/39/40/41 — RP-27-20+E1 is in the folder but Deprecated, so the
status='Active' filter in `liteAllowedStandards` excludes it). This was always
the design (the LS- prefix was an explicit stopgap "until that metadata is
synced"), and it answers the client's 2026-09 note that the Lighting Science
Collection "will now be distributed across multiple folders": as long as those
folders keep "Lighting Science" in their name the LIKE-match still finds them;
if they will not, the export needs an explicit Collection column. Verified
against wrangler: `d1 execute --remote --file` works on this account (an
earlier 401 was transient — the memory saying otherwise was deleted).

### The 260904 round (DO070-update, DO099–DO111): display filters, honest comparisons, and the permissions chart

Fourteen items (`260904_Lensey Feedback.docx`); `SEARCH_CACHE_SCHEMA` → **v16**.

- **Sub/superscripts are RESTORED, not detected (DO070, updating DO072).** PDF
  extraction flattens R_f to "Rf", so `sciNotate` (index.html) rewrites a FIXED
  vocabulary at render time — the TM-30 measures (Rf/Rg/Rcs and the compound
  Rf,hj / Rcs,h1 / Rf,CESi forms), Ra only beside its own words (bare "Ra" is
  anybody), Duv, and /m2-style squared units — applied to the Guide's rendered
  HTML, definition terms and bodies, and passage headings/text. It transforms
  only text BETWEEN tags, so links and attributes are never rewritten. Kept
  deliberately narrow: an over-eager transformer is the DO072a formula-detector
  mistake again.
- **Content checkboxes became DISPLAY filters (DO106).** Every search now asks
  the API for every kind (`collectFilters` sends all four + compare;
  `indoor_outdoor` is no longer sent), and `passesContentFilters` — mirroring
  `contentKindCounts` so a count and its checkbox can never disagree — trims
  what renders. The sidebar's Apply therefore NEVER re-runs the search (the
  client's explicit ask), the per-kind counts are populated for deselected
  kinds, and the response's `contentTypes` no longer overwrite the reader's
  selection (only `compare` still arms from the response, for DO79's disarm).
  LensyLite is unaffected: the Worker strips locked kinds server-side, which
  was always the boundary. Side benefit: one content_types shape per query =
  better response-cache hits.
- **The ANSI procedural pages appear in NO results (DO102).**
  `isProceduralBoilerplate` (search.ts) recognizes the change-proposal form and
  the continuous-maintenance process page by heading, and the form by its
  Submitter/Affiliation/Telephone field trio; applied inside
  `buildChunkResults` and `pickExcerptsForApp` (so the already-ingested vectors
  can never surface again, re-ingest or not) and folded into
  `looksLikeFrontMatter` for comparisons and the AI prompt.
- **Comparisons weigh evidence beyond the excerpts (DO109 — first pass; Zoe's
  detailed feedback is coming).** The reported failure: RP-43-25 absorbed LP-2
  and LP-11 whole (71 pages longer, its own 1.0 Scope says so) and the analysis
  said "Minimal". Three changes: `FamilyEdition`/`ComparisonContext` now carry
  `page_count` → the prompt states both editions' page counts as MEASURED FACT
  and forbids "Minimal" against a large growth; a SCOPE probe in
  `ensureCurrentEditionExcerpts` always fetches the current edition's
  front-of-document passages (a merger is declared in Scope by name — no
  topical retrieval reliably lands there); and the prompt leads the Extent
  section with any merger a current-edition excerpt states.
- **Reference entries lose the running header that bled past the page break
  (DO110).** `cleanReferenceEntryText` strips a trailing folio + (possibly
  truncated) prefix of the CITING document's title, matched on alphanumeric
  word runs, only at the entry's very end, and never when the remainder stops
  reading as a citation. KNOWN LIMIT, ingest-side: an entry whose FIRST line
  landed in the previous chunk starts mid-entry; that is reference chunk
  boundaries and needs chunker work + re-ingest.
- **RP-27 (DO101) was a DATA fix, verified live 2026-09-10:** RP-27-20+E1 is
  now Deprecated with superseded_by RP-27-26 in production D1 (`notDeprecated`
  in search.ts reads status from the standards index, so its main-index vectors
  stopped surfacing immediately — same shape as the DO096 RP-8 demotion). The
  family helpers already kept RP-27 ≠ RP-27.1 (dot ≠ dash in `standardFamily`,
  `LIKE 'RP-27-%'`). RP-27-20+E1 was re-ingested into the DEPRECATED index the
  same day (407 chunks, R2 `deprecated/`, its PDF moved to
  `pdfs/Deprecated Standards/` — the `Lighting Science/` copy was removed so a
  batch re-ingest cannot re-Activate it; its stale main-index vectors remain
  but `notDeprecated` filters them, same posture as the DO096 RP-8 demotion).
  Outstanding: **RP-27-26 itself — the client has not supplied the 2026 PDF**;
  when it arrives, drop it in `pdfs/Lighting Science/` and run
  `node scripts/ingest-pdfs.js --file <path>`.
- **Compare Versions suggests only what it can compare (DO107).** One lazy
  fetch of `/api/standards?status=all` on first overlay open builds
  `comparableFamilySet`: a family qualifies when a Deprecated edition's BASE
  (id minus +E#/R##/(R####)) differs from the current one's — a reaffirmed
  printing or errata reprint is the same document (DO083). The suggest list
  shows ALL matches in a scrolling box, not the first 8; until the fetch lands
  it is unfiltered rather than empty.
- **DO099** List Standards headings drop the "IES " prefix (display only — the
  grouping keys, filter matching and committee links are untouched). **DO100**
  the Definition card's LS-1 line links to ies.org/standards/definitions/
  (via `citationHtml`'s new `opts.href`). **DO103** Title and Technical
  Committee rows grow an "Only" button on cursor-over (visibility toggle, so
  row width never jumps; the handler preventDefaults because the button sits
  inside the checkbox's label). **DO104** the Reference card's markers block
  wears the same FROM THE STANDARD disclosure dress as the passage drop-down.
  **DO105** every AI Guide answer ends "Learn more at the IES eLearning
  Portal" beside the watermark — `https://elearning.ies.org/` (confirmed
  2026-09-10). **DO108** the page loads with the
  cursor in the search bar (re-focused on `lensy:auth`, since autofocus fires
  behind the gate) and the Recent/Try-searching drop-down opens on CLICK or
  typing, never on focus.
- **DO111 is the client's revised permissions chart, mostly config-pending.**
  Shipped now: the "Nudge after 10, cut after 20" half — `enforceDailySearchCap`
  returns used/cap, handleSearch attaches `searchCap` to the response OUTSIDE
  the cached payload (personal state, never shared), and the UI shows a quiet
  banner once half the window is spent. NOT shipped, needs client input: the
  tier rows (TC members/chairs → full at $174/$0) want the Wicket role slugs —
  `LENSY_SUBSCRIBER_ROLES` already takes a comma-separated list, so it is a
  config change once the slugs exist; "IES Non-Member, Non-Subscriber →
  Limited" contradicts today's tier `none` and needs a product decision; the
  Vitrium "Lighting Science Collection" duplicates folder is Vitrium-side and
  deliberately NOT indexed or linked; "add something to their AI Guide" for
  lite members is open (lite has the Guide locked off today).

### The DO089–DO097 round: a column that was never filled, and an edition that was live twice

The client's fourth round. Four UI items are small on their own; the three that
are not are all cases where the DATA was wrong in a way no amount of prompt or
CSS could reach — a schema column that had never held a value, a table's notes
attached to nothing, and two editions of one standard both flagged current.

- **The AI Guide folds after ~50 words, not after the first paragraph (DO089), on a pill (DO095).**
  `LEAD_WORD_BUDGET = 50`. The cut still lands on a BLOCK boundary, so an opening
  paragraph longer than the budget is split **while it is still plain text**:
  splitting the rendered HTML would risk cutting inside a link or a `<strong>`,
  which is why the fold was block-granular to begin with. `leadSentences` never
  halves a sentence — a first sentence longer than the whole budget is kept
  entire, which is what "approximately" buys. `foldAfter` is honoured only on a
  paragraph and otherwise falls back to the first one, i.e. exactly the previous
  rule. "Continue Reading" is now a bordered pill: as a bare blue label it "blends
  in to the appearance of all other hyperlinked standards", of which the Guide's
  prose is full.
- **`Class_of_Play` had been NULL in all 2,498 rows since the column existed (DO090).**
  The record was built from `parsed.classOfPlay`, which nothing ever produced —
  the schema's own comment ("I | II | III | IV (RP-6)") made it look as though
  RP-6 printed a per-row column. It does not: it prints a grouping LINE ("Tennis
  / Class I / Area of play …") that the hierarchy already captures, so the class
  is now read off the snapshot exactly the way the Lighting Zone is
  (`extractClassOfPlay`, deepest level first). The same numeral was also landing
  at the END of the leaf label, because `parsePrefixMarkers` only peels `[AT]` and
  `[LMH]` — production cards read "Target @ 18.3 m (60 ft) III" and "Shooting line
  IV". `stripTrailingClassNumeral` removes it **only when it matches the class the
  hierarchy already established**, so a label that legitimately ends in a numeral
  keeps it.
- **RP-43's "See Notes" is a column heading, not a cell (DO092).** "The 'See
  Notes' comment in RP-43 tables should be treated the same as a table footnote."
  The words appear nowhere in the data — 0 of RP-43-25's 226 rows store them.
  They head two of the Environmental and Visual columns, and the note numbers sit
  on their own line above: `5 6 7, 8, 9 10` → Glare 5, Uplight 6, Controls 7·8·9,
  Spectrum 10. **A comma binds within a column; a space opens the next** — that is
  the whole grouping rule, and why "7, 8, 9" is one column's three notes rather
  than three columns. `detectColumnNoteRefs` is anchored on the `APPLICATION
  TASK/AREA` line directly below it and refuses to read anything that does not
  yield exactly one group per column, because a partial reading would shift every
  note onto the wrong column silently. The numbers then join every row's refs,
  which is what pulls their TEXT into the notes disclosure — where the client
  asked for them to be defined. `FootnoteMarks.columns` records the mapping as
  provenance; nothing renders that key yet.
- **The highest `+E#` is the current edition (DO096).** RP-8-25+E1 and RP-8-25+E2
  are one edition printed twice, but both PDFs ship in the current folder, so both
  were ingested Active — and the AI Guide was citing two live standards where
  there is one. An edition carrying no marker is errata 0, so RP-8-25 is
  superseded by RP-8-25+E1; different YEARS are different base editions and are
  untouched (RP-8-22 is a prior edition by the ordinary folder rule, not by this
  one). Enforced at both ends: `findSupersededErrata` reclassifies the file before
  the ingest loop, and `findActiveSupersedingErrata` in the Worker relaxes the
  reaffirmed-printing guard **only because the superseding edition demonstrably
  exists** in D1. Measured on production: RP-8-25 is the only family in the corpus
  with two Active erratas, so this changes exactly one document today and prevents
  the next one silently.
- **"Further Reading" stops shouting (DO096).** The model writes the whole
  recommendation on ONE line — "Further reading: ANSI/IES RP-43-25 …, which
  provides guidance on …" — and the heading branch set the entire thing in bold
  display type, making the least important block on the card the loudest thing in
  it. Only the label stays bold now, on a smaller grey paragraph. Restricted to
  Further Reading on purpose: DO083's comparison headings stand alone on their
  line and genuinely ARE headings.
- **The table card invites the reader past the numbers (DO093).** An Illuminance
  Table card's disclosure reads "FROM THE STANDARD (browse relevant design
  considerations)". Table cards only — on a Document or Reference card the
  disclosure already holds prose, so the hint would say nothing.
- **One search bar at a time (DO097).** "Users found it confusing to see 2, with
  the same text." The floating bar now needs BOTH conditions — a search has run,
  AND the hero's own box has left the viewport — so scrolling back to the top
  hides it again. Watched with an `IntersectionObserver` rather than a scroll
  threshold, because the hero SHRINKS after the first search and any fixed pixel
  value would be wrong in one of the two states. No observer → the previous
  behaviour (appears after the first search). It is also drawn in the hero bar's
  own style, so it reads as that bar following the reader down rather than as a
  second one.

**Three Vectorize limits, measured 2026-08-29, that had made the orphan tool
unusable since it shipped.** `returnMetadata: 'all'` caps `topK` at **20** and the
scan cannot drop the metadata — `standard_id` is the only thing it reads — so at
100 every query threw and `/api/admin/scan-orphans` answered 500 **for its own
default**. `getByIds` caps at **20** IDs per call (25 throws) and `deleteByIds` at
**100** (200 throws): three different limits, so they cannot share a constant.
`enumerate-ids` now refuses a range needing more than 400 Vectorize calls up
front, naming the arithmetic, rather than half-answering into the subrequest
budget.

And the exclusion that matters more than any of them: **`LS-1-DEF-*` vectors have
no `standards` row by design** (DO33 — the definitions come from the ies.org
glossary REST collection, not from a PDF), so they matched the orphan test
exactly. The tool's happy path ends in a delete, and the one thing it pointed at
was the entire Definitions content type — 1,311 vectors. Recognised by BOTH the id
shape and `chunk_type === 'definition'`, because either alone is one rename away
from offering the glossary up for deletion again.

**What this round needs to take effect.** The UI items are live on deploy. The
three data items are not: `Class_of_Play`, the RP-43 column notes and the RP-8-25+E1
demotion are all written by the INGEST, so they appear only after `npm run ingest`
re-runs. The demotion is a deliberate production data change — one Active standard
becomes Deprecated — and should be run watching, not unattended.

### The 260820 feedback round, part two: restraint (DO080–DO088)

The second half of the same annotated document. Where part one was about not
printing what we cannot vouch for, this half is about not printing what nobody
asked for — an answer shaped to a template, a chip that repeats the banner beside
it, fifty cards for a question about zebras.

- **The AI Guide toggle belongs to the ACCOUNT (DO080).** `user_preferences`
  (migration 0014) keyed on the email from the `ies_auth` cookie, read through
  `GET /api/preferences` and written by `PUT`. localStorage is a MIRROR applied
  before the first paint so the toggle does not flash the default and flip a
  round-trip later; the server's copy wins. Only an explicit press saves — a demo
  search or a reset changes the state without the reader having chosen it — and
  `applyGuidePreference` refuses to switch it on for LensyLite, which has it
  locked off. Everything fails soft: no session (the staff bearer) answers `{}`
  and accepts a write as a no-op, and a missing table does the same.
- **Cards lost their duplicated furniture (DO081).** A Document or Reference card
  now reads document → chapter → passages: the designation and title come first,
  in bold, with the committee under them, then the chapter band. The page beside
  the title is gone — it is printed at the end of every passage — and inside a
  joined card (DO59) only the FIRST panel names the document; the rest open on
  their band with a designation chip. The Definition card lost its "DEFINITION"
  banner ("self-evident") and its "FROM THE STANDARD" heading with the repeated
  term ("it is clear that the text … is the definition"). An Illuminance Table
  card is untouched: its hierarchy is the application, and its page is the printed
  row's own, which nothing else on the card says.
- **A Table of Contents for every standard, free (DO082).** `outline_json`
  (migration 0015) is every heading in document order with its page, produced by
  the SAME page walk that finds the section titles — `extractOutline` is now the
  primary product and `extractSectionTitles` is derived from it, so the two cannot
  disagree. Served by `GET /api/standards/:id/outline`, gated on a session but NOT
  on a corpus tier ("even if the user is on LensyLite"), and rendered on the List
  Standards page as a per-standard disclosure that fetches on first open, indents
  by depth and links each entry to its page. Before a re-ingest it falls back to
  the section map — same headings, no pages — and says so on screen.
- **A comparison says how big the change is before saying what it is (DO083).**
  A new leading section, "Extent of the changes", classifies the substantive
  differences as Extensive / Moderate / Minimal, says why it matters, and GOVERNS
  the length from there (800–1200 / 500–1000 / 100–300 words, with the client's
  caps). "Substantive" is defined in the prompt in the client's own words, so
  renumbering and new figures do not count. Plus the reaffirmation rule, which is
  code rather than prompt: `baseEdition` strips `+E2` AND `(R2026)`, so
  TM-31-20(R26) is compared against TM-31-17 and never against TM-31-20 — the same
  edition reprinted. A family whose only prior edition is itself reaffirmed reports
  no comparison rather than inventing changes.
- **A regulated topic carries the AHJ disclaimer (DO084).** `needsAuthorityNotice`
  matches the client's seven topic families against the query AND against what
  retrieval returned — a "corridor lighting" question answered out of an egress
  section needs it too — and the UI renders the client's exact wording above the
  answer. Decided OUTSIDE the model on purpose: a disclaimer the model sometimes
  forgets is worse than none. The model is told it is there and told not to repeat
  it, it survives a degraded answer, and it is shown in its own banner when the
  reader has the Guide switched off. It deliberately ignores excerpt BODIES — half
  the corpus says "compliance" somewhere, and a notice on every search is a notice
  on none.
- **An out-of-scope question gets no citations, and a malevolent one gets nothing
  (DO085).** Two mechanisms. A weaponization or deliberate-harm question is
  refused by PATTERN before any retrieval, so it costs nothing and reaches neither
  Vectorize nor the model — "How can I use lighting fixtures to build a bomb?" was
  being answered with four paragraphs of IES citations and fifty cards. And a
  search that came back below the strong-match threshold — the same ~1-in-4
  population the refine prompt uses — gets one small-model question: could this be
  answered from lighting standards at all? A "no" clears the cards and the Guide
  and hands the reader the DO077 empty state with "restate the question". It runs
  BEFORE the 70B Guide, so an out-of-scope question never pays for one, and it
  fails OPEN in every direction: an error or an unreadable answer means in scope.
- **Tables and figures are findable by their captions (DO086).** The honest answer
  to "are they vectorized? is it multimodal?" is in `src/lib/document-assets.js`
  and repeated here: the embedding model is TEXT-ONLY, a table extracted as text
  IS indexed (as a `table` chunk the UI hides, because a raw grid dump repeats the
  data the card already shows), and a table or figure that is a RASTER IMAGE
  yields no text at all — no retrieval tuning will ever find its cells. What is
  always text is the CAPTION, which names the thing and carries a page. So
  `assets_json` (migration 0015) holds every "Table C-1 Sound Absorption
  Coefficients for Various Materials" with its page; a query's words are matched
  against captions on stemmed WORDS with a relevance floor; matches become chips
  on the card and lines in the AI prompt ("cite it by label and page; you cannot
  see its contents"). Measured on RP-1-24: Table C-1 is now the top match for both
  of the client's sound-coefficient phrasings, and "table of light loss factors" —
  a table that document does not have — correctly matches nothing. Until a
  re-ingest, captions are read out of the passages a search already retrieved.
- **The markers came off the top right (DO087).** No TM-24 chip ("a holdover from
  an old table format"), no Indoor/Outdoor chip ("already communicated by INTERIOR
  and EXTERIOR on the top left"). The eligibility still travels in the payload and
  the AI Guide still reads it; only the chip is gone.
- **The first sentence carries information (DO088).** The prompt forbids restating
  the question and names the two openings the client flagged as examples, and
  `stripOpeningFluff` removes one that slips through — a first sentence that
  matches a filler pattern AND cites nothing. The example the client marked GOOD
  ("Egress lighting refers to the illumination provided…") is a definition and
  stays; a sentence naming a standard is never removed.

**Two limits worth naming, because they will be noticed.**

1. **Page numbers are PDF indices, not printed folios.** *(Resolved 2026-11-09 —
   see "The 11/06/26 Teams notes": the folio comes from the PDF's /PageLabels.)* RP-1-24's Table C-1 is on
   PDF page 71 and prints the folio "62" — the number the client cited. Every page
   in Lensy (excerpts, citations, asset chips, outline entries) is the PDF index,
   because that is what the Library viewer's `#page=N` needs to land on the right
   page. So the links are right and the numbers read low by the length of the front
   matter (9 pages for RP-1-24). Fixing it properly means extracting the printed
   folio per page at ingest and showing folio-plus-link — a new column and a change
   to every citation surface, deliberately not smuggled into this round.
2. **A caption that is a raster yields nothing.** Measured on RP-1-24: five table
   captions extract cleanly, but Table 2-1 (the ceiling-gradient table the client
   pointed at, "the table on page 18") and Table 4-1 (cited eight times in the
   document's own prose as its central glare table) produce no caption text at
   all. Neither can be found by caption, because there is no text to find. That is
   the multimodal boundary above, and the only fix is OCR or a vision model over
   the page images at ingest.
3. **A caption cut by a two-column page cannot always be rejoined.** The
   continuation join fixed the clean cases (Table 4-2 now reads "UGR Values and
   Corresponding Descriptive Glare Criteria" rather than stopping at
   "Descriptive"), but about two figure captions in three on RP-1-24 are cut
   mid-phrase — sometimes mid-word — because the next line on the page belongs to
   the OTHER column, not to the caption. The join refuses those on purpose rather
   than splicing two columns together. A truncated caption is still a usable
   locator; it is just a shorter match target.

### The 260820 feedback round: accuracy over completeness (DO062–DO079)

The client's third annotated round. Its organizing principle, stated by them for
formulae and applied here to locators as well: **when the extraction cannot be
trusted, say where to look instead of showing a wrong reconstruction.**

- **A locator we cannot vouch for is not printed (DO071).** `src/lib/section-titles.js`
  is the single set of rules for reading a heading, used at BOTH ends: the ingest
  writes clean numbers and titles, and `attachSectionTitles` re-checks whatever is
  already in `sections_json` so the corpus indexed before the rules existed stops
  printing the bad ones. Three reproduced causes, each with a measured fix:
  - LP-1-24 p. 77 prints "13.4 Light Distribution on Task Plane (Uniformity)"; its
    subsetted font drops the period, so the parser reads "13 4 …" — which
    `SECTION_RE` could not match at all, leaving every chunk on the page under the
    PREVIOUS section's number. `normalizeSectionNumber` restores the separator, and
    a `chapter` context disambiguates the one case the line cannot: inside chapter
    1, "11 4" is 1.1.4; inside chapter 13, "13 4" is 13.4.
  - LP-9-25 p. 68 is a two-column annex whose two headings share a baseline, so the
    line arrives as two headings plus body text under one number.
    `sanitizeSectionTitle` cuts at the second number, at a run-in sentence, and
    where Title Case gives way to the next column's prose; a heading printed over
    two lines is rejoined (display font at the same margin, or the run-in word
    before the body's first full stop).
  - A number the document cannot have printed ("131", "1810", "2025") is refused
    outright — `trustedSectionLabel` in the Worker clears it from the excerpt, so
    the card prints designation + citation with no locator rather than "§131".
  The space-separated reading is gated twice, because a table row looks exactly
  like a heading whose periods were eaten: it is not read on a page dense with
  numeric rows, and never when the "title" itself carries numbers ("10 20 Task
  Area 300 0.76" would otherwise stamp §10.20 onto the rest of the page — DO071
  recreated from the other side). A two-line heading likewise joins only when the
  first line reads UNFINISHED (it ends on a joining word or an adjective) and the
  next line does not open with a sentence word — without both, "4.2 Task Plane
  Lighting" followed by "Fig. 4 shows…" became "Task Plane Lighting Fig".
  Measured on the shipped PDFs: LP-1-24 `13.4` → "Light Distribution on Task Plane
  (Uniformity)", `1.1.4` → "Visual Comfort"; LP-9-25 `A.1.1.3` → "Regular Area With
  Single Row of Individual Luminaires", `Annex A` → "Field Measurements" — all four
  exactly as the client wrote them. Suspicious titles: LP-9-25 6 → 2, RP-43-25's
  bibliography artefact (`8` → "PMID: 16494083") gone. **The residue is LP-1-24's
  specification-outline appendix and the public-review comment form**, whose
  numbered cells are indistinguishable from headings without page-level layout.
- **A formula is named, never reproduced (DO072 / DO072a).** A PDF equation is a
  LAYOUT: pdfjs returns the fraction bar as a run of underscores and the numerator
  beside its denominator, so any text reconstruction is wrong.
  `src/lib/formula.js` detects one and `guardFormula` removes it from every excerpt
  as it leaves the Worker — one definition, so the same text reaches the card, the
  prompt and a saved collection.
  **The detector is deliberately narrow, and that is the whole design.** The only
  evidence it accepts is a fraction bar, or an assignment (`X =`, or `≡` beside a
  Greek symbol) together with a symbol. An earlier version also counted operators
  and Greek letters, which flagged ordinary IES sentences — "values are within
  ±10% of target, and ratios of ≥0.7 apply", "the luminous flux Φ, the wavelength
  λ … are defined in LS-1" — and the stripper then deleted the OPERATOR and kept
  the NUMBER, turning a criterion into a different criterion inside quotation
  marks attributed to the standard. An over-eager formula detector is worse than
  none. For the same reason the stripper is run-ANCHORED: a token is removed only
  as part of a run containing an anchor, and an ordinary word (three or more
  letters, nothing else) ends the run — which is what keeps "is used to
  approximate…" intact. The card prints "Formula not shown — open the
  standard in the Library to see it." beside whatever prose survived, and the
  passage stays in the list precisely because the reader needs the link to that
  page. The Guide is told a formula is there (`formulaOmitted`) but never shown
  one; `stripFormulasFromAnswer` removes any it writes anyway, keeping the
  sentence: "This formula, Φ… = …, is used to approximate" → "This formula is used
  to approximate", which is the client's own suggested wording.
- **One Document card per CHAPTER (DO073).** `groupSiblingResults` groups body
  excerpts by `chapter|<standard>|<chapter>` instead of by section, the blue band
  prints "Ch. 8 – Outdoor Lighting Design Process" (`chapterBannerLabel`), and each
  passage inside keeps its own section heading, page and Library link. The chapter
  and its printed title come from the server (`excerpt.chapter`), so a standard
  with no `sections_json` still groups and reads "Ch. 8". Order inside the card is
  RELEVANCE, not page — "shift highest-quality results to top while retaining
  visual relationship within a document/chapter" — which supersedes DO40's page
  sort. The card takes the position of its best member, so the best chapter leads.
- **"FROM THE STANDARD" is open, and looks pressable (DO070).** Readers did not
  recognize it as a drop-down: it now starts expanded, the caret is two static
  glyphs (down closed, up open) rather than one rotating one — "lose the animation"
  — and the summary is a bordered strip with a filled caret tile and a Show/Hide
  label. Nothing about what it contains changed.
- **A comparison is a chapter-grouped, bolded list (DO062).** The prompt's three
  fixed sections stay; inside each, findings are bullets grouped under their
  chapter, ordered by number, each opening with its section number AND printed
  title in bold plus the page in brackets. `max_tokens` 4000 → **6000**. The UI
  renders the nesting as one `<ul>` with indented hollow markers (one block, so the
  "Continue Reading" fold can never cut inside a list), and `boldLeadingLocator`
  bolds a locator the model left plain. `LOCATOR_SCAN_RE` now also links a section
  named at the END of a sentence ("see Section 6.2.") — the lookahead was refusing
  exactly the common case.
- **A reference chip prints the reference NUMBER (DO064).** The badge fell back to
  the match COUNT when the number could not be read, so a work LS-2-20 numbers 5
  was chipped "LS-2-20 1" — which reads as a reference number and made the link
  look wrong. It is now "#5", a count is marked "×N" and only when > 1, and the
  chip's page resolution gained a middle step: in-body marker map →
  **a page this search already retrieved that names the cited work**
  (`findCitingPageInExcerpts`, free — it scans chunk metadata retrieval already
  produced) → the bibliography page. The family match carries a digit boundary:
  without one, "RP-4" matches inside "RP-43-25" and the chip would claim a page
  that cites a different standard. A Reference card's primary button now says
  "Open cited standard", because "Open in Library" read as the CITING document —
  that link is the per-entry "p. 79 · Open in Library ↗", which is what the client
  asked to keep.
- **A search that IS a standard gets no Guide (DO075).** `findStandardLookupResults`
  answering at all *is* the test for "searches for a specific standard without any
  additional question" — it only fires on a whole-query designation or title — so
  it is awaited before the Guide is launched and clears `includeAISummary`. The
  response says `aiGuideSuppressed: 'standard_lookup'` and the UI stays silent
  instead of printing "the AI Guide could not generate a response". Suppressing
  AFTER the cache key is built is safe: the decision is a pure function of the
  query and the corpus, and the corpus is in the key via `dataVersion`.
- **An empty result set offers ways out (DO077).** `src/lib/no-results.ts` builds
  the guidance from the query and the filters that were actually applied — the
  client's example ("only Illuminance Tables selected" → "search document bodies
  too") is its first rule — plus a location reset, a one-word spelling correction
  against the LS-1 vocabulary (read from D1 only on this path), a rephrase hint
  and a way to reach a human. Each is a BUTTON that does the thing. Note the one
  suggestion that could NOT be a filter reset: a standard/zone scope is inferred
  from the QUERY (`inferFiltersFromQuery`), never sent by the UI, so resetting the
  filters would re-run the identical search — the button instead re-runs the query
  with the narrowing words removed (`stripScopeFromQuery`).
- **Compare Versions is one-shot (DO079).** `disarmCompare` clears it after the
  comparison it was armed for and re-stamps `lastSearchFiltersKey`, so closing the
  sidebar does not silently re-run the search as a non-comparison. It fires on
  `wasComparing || filterState.compare` — the second half is the path that
  actually caused the reported stickiness: "what's new in RP-8?" arms nothing up
  front, the WORKER recognizes the phrasing, and `renderResults` then arms the
  pill from `isVersionComparison`.
- **The Guide sizes its answer to the question (the round's opening Note).** The
  prompt no longer prescribes 3–5 paragraphs and a Further Reading section: it asks
  the model to decide first, explicitly permits ONE paragraph citing ONE standard,
  and permits a two-sentence "the standards do not cover this" (with
  Standards@ies.org) as a complete answer. `answerStyle` (`auto` | `brief` | `full`)
  is in the request and the cache key for a caller that wants to pin it; `brief`
  caps `max_tokens` at 700 as well as asking, because a cap is the one instruction
  a model cannot talk itself out of. No UI control yet.
- **The portal embed (DO076).** `src/frontend/embed.html` previews and hands over a
  **JavaScript-free** GET form (`docs/VITRIUM_EMBED.md`): submitting it opens
  `lensy.ies.org/?q=…` in a new tab, which the existing `?q=` deep link already
  runs. No JS and inline styles so it survives a header field that strips scripts;
  not an iframe, because `frame-ancestors 'none'` forbids one by design. The
  sign-in bounce preserves the query (`auth-gate.js` returns to path + search).
- **Clicks are recorded, not yet learned from (DO078).** Nothing could be learned
  because nothing was measured. `POST /api/events` → `search_events`
  (migration 0013) records which card was opened, from what position, whether it
  was the FIRST of that search, and which filters were engaged afterwards; the same
  privacy contract as `search_log` (no user id, no IP, no session). Exported at
  `GET /api/admin/search-events.csv`. Only a link that actually opens the Library
  is instrumented — a DOI or publisher link on a Reference card is not, or the row
  would credit the citing standard's page to a reader who left for doi.org. **`search.ts` does not read this table** —
  turning it into a click-through prior that breaks ties inside the existing score
  epsilon is the next step, and it needs weeks of rows before it is evidence rather
  than a guess.

**What each fix needs to take effect.** The Worker changes are live on deploy, but
three of them only reach their full value with more:
`SEARCH_CACHE_SCHEMA` is bumped to **v11** (prompts and result shape both changed),
migration **0013** must be applied before `/api/events` can store anything, and the
section-number fixes are *two-sided*: the Worker suppresses a bad number
immediately, but correct numbers and titles for LP-1-24-style documents come from
`extractSectionTitles`, so they appear only after `npm run ingest` re-runs.

### Cover images and descriptions come from the PORTAL, not from Vitrium (2026-08-24)

The Lighting Library portal serves every cover publicly:

```
https://lighting.ies.org/api/portal/ies/Thumbnail?externalKey=<LatestVersionId>
```

200 `image/png`, **no credential** — so the URL goes straight into an `<img>`; no Worker proxy, no API key, no reader session. `lighting.ies.org` is in `img-src` (it was not before), and every cover carries a delegated `error` handler so a bad key degrades to the "No cover" placeholder instead of a broken-image icon.

**The trap that cost a round of debugging:** that `externalKey` is the portal's **`LatestVersionId`**, NOT the "External Key" column in Vitrium's export. They are different identifiers sharing a name. Measured across the whole 2026-08-24 export, in which 108 of 113 current standards carry a Vitrium External Key: **every one answers 404**, while a portal key answers 200. Vitrium's Doc ID, Folder ID, Doc Code and the viewer short code all 404 too, and the endpoint ignores every parameter name except `externalKey` (unknown names return `null`). `sync-metadata.js` therefore refuses to build cover URLs from the Vitrium column and prints a warning naming the confusion.

The portal's own document list (`PortalDocuments` JSON, saved at `scripts/data/portal-documents.json`) is the source, joined onto the CSV export by **Doc Code** — 274/274 rows matched. It supplies the three things Vitrium's export does not carry:

| Portal field | Column | Coverage (113 current) |
|---|---|---|
| `LatestVersionId` → cover URL | `thumbnail_url` | 113 |
| `Description` | `description` | 79 |
| `Authors` | `author` | 112 |

Run as `node scripts/sync-metadata.js --csv <export.csv> --portal scripts/data/portal-documents.json`. Synced 2026-08-24: covers 1 → **111**, descriptions 0 → **79**, committees 110 → **112**. (111 not 113: `LS-1` is the definitions source and has no Vitrium PDF, and `RP-8-25+E1` is a stale Active row superseded by `+E2` — it appears in no export.)

`author` is written with `COALESCE`, never overwritten: the committee is transcribed from each PDF's cover at ingest (DO29/DO46) for 110 standards, and the portal's field fills the gaps rather than replacing a reading of the document itself. `description` and `thumbnail_url` are plain overwrites — the portal is their only source.

### The 2026-08-24 wireframe round: Library Tools, a docked sidebar, and every result

The client's second annotated round. Mostly UI, with four backend changes.

- **`Library Tools`** collapses Browse Your Lighting Library + Compare Versions + List Standards into one banner drop-down left of the account menu (the icon is a placeholder the client flagged as undecided). **Advanced Search** is a link under the search box, before the first search only: it opens the Contents checkboxes inline, in the wireframe's two-column layout. After a search the sidebar owns those controls and the link steps aside. A content kind therefore has TWO controls, so `pillsFor()` paints every element carrying that `data-filter` — a single `querySelector` left the hero panel stale.
- **The Sort/Filter sidebar is dynamic and docks itself.** It appears only after a search ("don't display until after search"), and on a screen ≥1280px it **begins open, undimmed**: no backdrop, no scroll lock, `body.sidebar-docked` shifts the content clear of it while the gold header stays full-width and overlaid, as drawn. Narrow screens keep the modal overlay. "View Results" is now **Apply** (a docked panel applies without closing). Its Documents lists (Publication Type / Title / Technical Committee) are derived from the CURRENT RESULTS with per-entry counts, and a group with nothing in the results is hidden outright. The `Narrow to:` chip row is gone — the sidebar replaced it.
- **Every result is returned, with the weak ones folded away.** `MAX_LIMIT` 50 → 200 and the response carries `confidenceThreshold` (the same `STRONG_MATCH_THRESHOLD` the advisory banner uses). Under the Relevance sort the UI splits the pool there and prints a read-more bar — "View N low-confidence matches"; other sorts do not split, since "weaker below" would be a lie when the list is not ranked. A whole-document card counts as confident whatever it scored. This is everything RETRIEVAL produced, not the whole library: Vectorize still answers with topK=50, which the pipeline expands.
- **The AI Guide folds after its first paragraph** ("Continue Reading"). The fold cuts on a block boundary and always carries a heading into the lead, so it never opens on a bare label. Everything is in the DOM from the start — the copy guard and print withholding are unchanged.
- **The Guide's locators link to chapters.** New `sectionLinks` (per standard: section → URL, page → URL, built by `buildSectionLinkMap` from retrieval alone) lets the UI hyperlink "§4.2" / "p. 21" as well as the designation, attributing each locator to the most recently named standard. Fail-closed: a locator retrieval never reached stays plain text.
- **A comparison shows document cards only** (client: "no other search result cards"). Stripped AFTER the AI runs — the analysis is written from those passages — and never to an empty list: if the family resolved no edition cards, the passages stay rather than leaving a written analysis over "No results found". The link maps are built pre-strip, so the Guide's citations still resolve. The hero's compare hint is deleted.
- **The refine prompt is AI-written and rarer.** `generateRefinePrompt` (`src/lib/refine.ts`) returns `{question, terms}` — a ≤10-word follow-up plus its own suggested answers, with designations rejected by the parser (the old chips came from `application.category`, which for an excerpt card IS the designation). Gated on the server's `noStrongMatch` alone; the "broad pool" heuristic is gone, since it fired far more often than the client's "1 in 4". Runs parallel to the Guide, so it costs no wall-clock time.
- **List Standards** groups by authoring committee only (alphabetical, then alphanumeric by designation), drops "## pages indexed" and the per-row Search button, and renames Read → **Open in Library**. The webstore Category level is gone.
- **"Save Search" is "Bookmark" everywhere** — cards ("+ Bookmark" / "Bookmark Again"), the modal, the bulk action, and the collections page ("My Bookmark Collections", "New Bookmark Collection"). The `save-search-btn` class and the `/api/projects` payloads are untouched.
- Also removed: the results-header **print** button (Ctrl/Cmd-P and its excerpt withholding remain).

### The 2026-08-20 wireframe round moved every control (UI only)

The client's annotated wireframes reorganized the search page chrome. **`filterState` and what reaches the API did not change** — the same `guide`/`compare`/content-kind booleans travel exactly as before; only their CONTROLS moved. All existing tier locks (DO53) still apply to the relocated controls, because everything still carries `data-filter`.

- **Gold banner on every page**: Browse Your Lighting Library (opens `lighting.ies.org`), **Compare Versions** (formerly Compare Documents — now opens a floating window with its own input; the window arms `compare` and runs `buildCompareQuery(designation)`, the demo search's phrasing), **List Standards** (formerly Table of Contents, page heading renamed too), and a hamburger **account menu**: signed-in email, tier name, the **AI Guide toggle** (moved out of the search box; menu item reads "Disable/Enable AI Guide"), **My Bookmarks** (formerly Saved Searches, → projects.html), Subscribe (lite only), Sign out. auth-gate's appended chip is CSS-hidden on index only; the menu copies its logout href.
- **White hero** with the circular Lensy/LensyLite mark (`#wordmark` still lives there, so `applyTier` is unchanged in contract) and the search box with the gold Search button. Placeholder: "Type a topic or ask a question".
- **The content filters left the hero for a Sort/Filter sidebar**, opened from a floating trigger anchored top-left. Contents checkboxes = the same four kinds (labels per wireframe: "Document Body", "Definitions (ANSI/IES LS-1)", "References", "Illuminance Tables"); Interior/Exterior are permanent nested checkboxes and the Illuminance Tables row is their PARENT (toggling the kind switches both; the old click-to-open `location-menu` is gone). "View Results"/backdrop/Escape all APPLY: content-kind or Interior/Exterior changes re-run the search (compared against `lastSearchFiltersKey`), everything else re-renders locally.
- **Sort** (client-side reorder of the same pool): Relevance (default = API order), Date (`editionYearOf` off the designation), Title, Designation (numeric-aware), Technical Committee; asc/desc; un-sortable results always land last.
- **Documents narrowing** (client-side, all-selected = inactive): Publication Type (prefix of the designation), Title (matches by FAMILY via `familyOf`, so deprecated comparison editions stay with their standard), Technical Committee. Lists fill from `/api/standards` (fetched on `lensy:auth`), falling back to the current result set. Counts follow the wireframe: Contents shows its selected count, Documents groups show 0 unless actually narrowing, FILTER/trigger badge is the sum.
- **Standard-name auto-suggest** in the search box: ≥3 typed chars matching a designation or title offer up to 5 standards; clicking runs the designation search (→ DO47 whole-document card).
- **Refine your search overlay**: after results render, if `noStrongMatch` or the pool is broad (≥20 results across ≥5 standards), one brief follow-up with clickable terms drawn from the result categories; "No thanks" is remembered per query. Never on comparisons.
- **Cream footer** ("Lensy — IES Assistant").
- Wireframe items needing backend support, left as UI-only best effort: the Compare Versions suggestion list cannot yet be limited to standards WITH a previous edition (the index doesn't say), and the refine prompt's question is generic rather than query-aware.

### The search UI is one row of content filters (client DO57) — superseded by the 2026-08-20 wireframes above; the filterState contract described here still holds

"Refine search UI / Simplify UI." The filter section holds content KINDS and nothing else; the two tools that are not kinds moved to where they are used.

- **AI Guide** is a toggle inside the search box, modelled on the Google search UI the client named. **Compare Documents** is a button in the top banner, beside Saved Searches and the Table of Contents; while it is armed the hero prints a hint, because the header is not where a reader looks for state. Both still travel in `filterState` and reach the API exactly as before — only their controls moved. (DO58 is expected to redefine what Compare Documents *does*; this change moved it, it did not redesign it.)
- **All four content kinds start selected and any combination is allowed** — nothing in the row locks anything else any more. Document Comparison used to disable the whole row; it no longer does.
- **Illuminance Tables is a multi-select.** Its pill opens a panel holding Interior Applications and Exterior Applications, and the `tables` kind is DERIVED from them: clearing both excludes Illuminance Table results altogether. `alignTablesSelection` holds that invariant in both directions whenever the state is set from outside the panel (a demo search, a reset, or the content types the backend reports).
- The Search button stayed, though the client's wireframe omits it: Enter alone is not a discoverable way to submit a search.

### The AI Guide is on by default (client, 2026-08-14)

"AI guide will now be on by default." `DEFAULT_FILTER_STATE.guide` is `true`, the toggle is painted pressed in the markup so the first paint matches the state a search will run with, and all four demo searches leave it on — a demo that silently un-pressed the toggle would read as the control breaking.

What it changes and what it does not:

- **Nothing about retrieval, scoring or ordering.** `includeAISummary` reaches only the response-cache key and the LensyLite check; `runSingleSearch` never sees it. The Guide is handed the top 8 results AFTER they are selected and ordered, so the flow is cards → Guide and never the reverse.
- **Every uncached search now waits for a 70B generation**, because the AI runs inside the same `Promise.all` the response awaits. The KV summary cache absorbs repeats (keyed by mode + query + top-5 result codes), but a cold query is slower for everyone now, not only for the users who asked for an answer.
- **The API default stays `false`** (`body.includeAISummary === true`), so ingest, the verification harness and the Phase 5 external API are unaffected. This is a UI default, not a protocol change.
- **LensyLite still has it locked off** — `normalizeForTier` clears `guide` on every state replacement and `handleSearch` forces `includeAISummary = false` for tier `lite`, so the new default cannot spend the AI budget on a tier that does not include it.
- `aiGuideRequiredNotice` (version comparison run without the Guide) now fires only when a user deliberately turns the toggle off.

**The mismatch this made visible — now closed by AI curation (below).** The Guide reads better than the first few cards for structural reasons — it receives up to 3 passages per result (the ones collapsed behind "From the Standard"), it sees 8 results at once and may answer from the 6th, table rows reach the top partly on sheer volume of application vectors rather than on fit, and the 0.01 tie epsilon clusters sibling rows so the top cards are often four variants of one row. Since 2026-08-20 the Guide's citations feed BACK into card ranking, and a parallel AI pass curates the rest of the pool.

### AI curation of the card order (client, 2026-08-20)

"The cards' selection and priority heavily influenced by the logic used by the AI Guide (promote the cards the Guide actually cites) … have the rest of the cards also curated by the same logic … If they disable 'AI Guide' then they lose that curation." Implemented in `src/lib/curation.ts`, wired in `handleSearch`.

- **Two signals.** (1) `rerankResults` — a second AI pass over compact one-line descriptors of the WHOLE pool (up to 40 results, not the Guide's 8) returns a best-first order; it runs **inside the same `Promise.all` as the Guide**, and its output is a short JSON array while the Guide writes paragraphs, so it adds no wall-clock time. (2) `extractGuideCitations` — a result is "cited" when the Guide's text names its standard's designation AND one of its own locators (§section or p. N); a designation named with no matchable locator promotes that standard's best-ranked card. Cited results carry `citedByGuide: true` and the UI badges them "Cited by AI Guide" (gold chip).
- **Final order:** `[definition term-matches] [Guide-cited, capped at 12] [rest]`, the rerank order deciding sequence within each band. The definition pin preserves DO33 ("a search for 'Color' must return the color definition"); whole-document cards (DO47) are prepended AFTER curation so a named standard still lands on top. Overflow past the promotion cap keeps the badge but stays in ranked position.
- **Gating is the point:** curation exists only when `includeAISummary` is true (Guide off → the plain vector ranking, by design), never on version comparisons (their order is its own client spec, DO27/DO42), and a **degraded** Guide contributes no citations — its fallback text is a bare list of every standard in the result set, which would "cite" everything. Everything is fail-open: a rerank that errors or returns garbage yields the un-curated order.
- **Response:** `curation: { applied, reranked, promoted } | null`. The UI appends "· ordered by the AI Guide" to the results meta and relabels the sidebar sort option "Relevance — AI curated (Default)". The response cache key already contains `includeAISummary`, so curated and un-curated answers never share an entry; the rerank has no KV cache of its own (the response cache absorbs repeats — a cached payload whose rerank had failed simply stays un-reranked until TTL).

### Result cards from one document are joined (client DO59)

Adjacent Document cards of the same standard render inside ONE shell, each section keeping its own banner, designation, citation, committee credit and "From the Standard" list — the join is the container, not a merge, so nothing a single card said is lost. Only *adjacent* groups join, so the relevance order of the list is untouched, and deprecated editions never join: on a version comparison each edition is its own card with its own amber notice.

`renderResultCard(group, index, { nested: true })` renders the panel form (no outer article shadow, no left stripe — the container carries it); the panel is still an `<article>` because the footnote-marker and copy-guard handlers walk up to the nearest one to find "this card's" notes and citation.

### "FROM THE STANDARD" is bold black (client DO60)

The disclosure that reveals the standard's own words is the most important control on a card, so its heading and passage count are set in bold black rather than the small grey the rest of the card metadata uses. Same treatment on the Definition card.

### "+ Save Again" for a result already filed (client DO61)

A Save Search button whose result is already in one of the user's collections reads **Save Again** in a desaturated fill. Saving again is still allowed — the same passage legitimately belongs to more than one collection, and the server's duplicate guard is per collection.

`POST /api/projects/saved-status` answers it: the page sends the same save payloads `saveSearches` takes, and the Worker derives each item's identity with the very function that de-duplicates a save (`normalizeSavedItem` → `syntheticItemCode`), so the button can never disagree with what the save endpoint would do. It returns one boolean per item and nothing else — no titles, no collection names, no ids — across every collection the user owns. The call is fired after the results render and its failure is silent: a missed answer just leaves the button reading "Save Search". The client-side identity (`savedResultKey`) is derived from the RESULT, not the payload, so the key built while rendering a card and the key built while asking the server always match.

### Whole-document cards (client DO47)

A search whose WHOLE query is a standard's designation or title returns that standard itself, at the top of the results — before this, "RP-3-20" returned nothing at all, because a bare designation matches no prose and is not an application name.

- `parseDesignationQuery` accepts every variation the client listed: `RP-3`, `RP-03`, `RP-3-20`, `RP-03-20`, `RP-3-20+E1`, `RP-03-20 E1`, with or without an `ANSI/IES` prefix or an `(R2023)` reaffirmation marker. A family without an edition resolves to the current edition; an edition IES no longer publishes resolves to the current one as a *close* match (score < 1).
- A title lookup requires the query to be a close match to the title with its series preamble removed ("Lighting Educational Facilities" → *Recommended Practice: Lighting Educational Facilities*), and is skipped for anything shaped like a question.
- The card carries the same metadata as the Table of Contents — thumbnail, Vitrium content description, hyperlinked authoring committee, Read/Buy — and prints the full designation + title (client DO45).
- Deprecated editions never answer a lookup. The same builder (`buildDocumentResult`) produces the per-edition cards a version comparison adds, and those ARE flagged deprecated.
- Gated on the Documents pill: a whole standard is a Document, so a search narrowed to Definitions or References does not get one.

### Document titles come off the cover (client DO48)

A search for "office" returned RP-1-24 titled *Lighting Design for Commercial Interiors*; its cover reads **Recommended Practice: Lighting Office Spaces**. The chain behind that: the PDF `/Title` metadata is empty for the entire corpus → the ingest wrote `standards.title = <id>` → `fetchStandardsIndex` fell through to the curated list in `src/config/standards-schema.json`, whose entry was a guess.

- `src/lib/cover-title.js` reads page 1: the designation line, then the all-caps title block above the "AN AMERICAN NATIONAL STANDARD" boilerplate, title-cased (minor words, acronyms, and bracketed acronyms preserved). It also reads "Prepared by the … Committee" for the authoring credit (DO29), which the Vitrium export has not supplied yet.
- The covers are set in a subsetted font whose punctuation lands on C0 control code points — `LP<1F>2<1F>20` is `LP-2-20` — and **which character a code stands for is decided by the subset, so it differs per document and the codes collide**: on RP-44-21 U+001F is `(` and U+001E is `)`, while on every LM cover U+001F is `-` and the bracket pair is U+001E…U+001D. A fixed mapping cannot serve both; read with RP-44-21's rule, `LM-47-20(R2023)` came out `LM-47(20)R2023-` and `DISCHARGE (HID) LAMPS` came out `DISCHARGE -HID- LAMPS`. So the cover teaches us its own font: `inferHyphenGlyph` reads the separators inside the designation line — which are hyphens by definition, since a designation is `LM-9-20` — and once the hyphen code is known every OTHER control code on that cover is free to be a bracket. A cover printing real punctuation (most of the corpus) learns nothing and keeps the original U+001F…U+001E rule.
- `TITLE_STOP_RE` stops the title block at the approval stamp, but **the entire LM series titles itself "APPROVED METHOD: …"**, so the stop fired on the title's own first line and 40-odd Lighting Measurements standards fell back to showing their bare id. The stop now carries a `(?!\s+method)` lookahead.
- Measured on the current corpus: **110 of 113** standards yield a title, a designation and a committee. The three that do not are scanned-image covers that yield no page-1 text at all (LM-75-19, RP-39-19, TM-34-19).
- The ingest upsert refreshes `title` only when it has a real one (`excluded.title <> standards.id`), so a standard whose cover cannot be read keeps whatever was synced rather than being reset to its id.
- The curated fallback list is now transcribed from those covers and is documented as a last resort — never a guess. It matters only for a standard that has not been re-ingested.

### A vector's excerpt is cut on a character boundary

`excerpt_text` is truncated to its budget with `substring`, which counts UTF-16 code units: a cut landing inside a surrogate pair keeps the high half and orphans the low one. A lone surrogate has no UTF-8 encoding — it survives `JSON.stringify` as a `"\ud835"` escape and Vectorize rejects **the whole upsert batch** decoding it (`VECTOR_UPSERT_ERROR (code = 40023): failed to parse upsert vectors request in json format`), which reaches the ingest script as a bare 500 naming neither the document nor the chunk.

Found on TM-31-20, the one standard of the Lighting Measurements batch that would not index: it writes its math in astral code points (𝐫 = U+1D42B, 𝛌 = U+1D6CC — 981 of them) and on p. 64 one sat astride the 500-character budget. `excerptText()` in `src/workers/ingest.ts` drops the orphaned half, at a cost of one character of one excerpt; all three metadata sites (chunks, definitions, applications) go through it.

### Library links open on lighting.ies.org, never on Vitrium's host

Vitrium's document export gives each standard an opaque short code on Vitrium's OWN viewer host (`https://view.protectedpdf.com/2H4QTw#page=43`), and that is what `standards.vitrium_web_url` stores. Handing it to a reader fails twice: the IES Lighting Library session lives on `lighting.ies.org`, so the reader meets a Vitrium auth error, and after signing in the standard opens at page 1 — a `#page=N` fragment is never sent to a server, so it does not survive the sign-in bounce. The branded host serves the same short codes, so the fix is a host swap with path, query and fragment carried across verbatim (`toLibraryUrl` in `src/lib/library-url.js`).

- Applied on the way OUT, at the few places a URL is read from D1 — `fetchStandardsIndex` and `selectStandardRows` (every search card, reference chip, AI-Guide citation link and application deep link is built from those two), `/api/standards` for the Table of Contents, and the saved-collection reads. Rows already stored with Vitrium's host are therefore corrected without a data migration, and the export stays the source of truth.
- Also applied on the way IN for saved items (`normalizeSavedItem`), so a newly filed collection row holds the link in the form the reader should open. It is not part of the dedupe identity (`syntheticItemCode` ignores the URL), so nothing already saved changes code.
- Any other link — a DOI, an ies.org glossary page, a Buy URL, an already-branded link — passes through untouched, which is why the rewrite is safe to apply to any link-shaped column.

### Access tiers: Lensy and LensyLite (client DO53)

| Who | Tier | Gets |
|---|---|---|
| Lighting Library subscriber | `full` | everything |
| IES member, no subscription | `lite` | the Lighting Science collection; Illuminance Tables and Document Comparison are shown locked. **The AI Guide is included as a trial, metered at 20 searches/day (DO999, 2026-09-17) — it used to be locked** |
| invited guest | whatever `invited_users.tier` says | see below |
| any other IES account | `none` | a collection someone shared with them, nothing else |

- **ON since 2026-08-12.** The subscription signal now exists: Wicket files Lighting Library purchases as person memberships with `membership_category='subscription'`, the AuthIES import slugifies the tier name into `users.roles_json`, and that rides the `ies_auth` cookie. `LENSY_SUBSCRIBER_ROLES="lighting-library-full-access"` names it — the slug of the Wicket tier, kept in a var because that name is editable in the client's admin. Measured that day: 546 hold it, 7,552 members do not. **2026-10-22:** `lighting-library-sustaining` (Wicket "Lighting Library (Sustaining)", a seat out of a sustaining organization's user cap) joined it — Dan: "sustaining assignments would count towards subscribers in both Vitrium and Lens"; AuthIES admits the same slug in Vitrium.
- **Turning it on took access from nobody**, which is why it could be done without a rollout: the five `invited_users` rows are all `admin`/`staff`, and the only four accounts that had ever set an IdP password were those same admins, all four also holding the subscription. Everyone else was still `pending` at the IdP and could not sign in at all. Leaving it off was the actual risk — with `is_member` freshly populated and `ALLOW_MEMBERS_WITHOUT_INVITE` true, every member who activated would have landed on full Lensy.
- **The door no longer turns anyone away** (2026-08-12). `decideAccess` has no `not_invited` denial: any account the IdP authenticated reaches Lensy. It was the only thing keeping the 119 people who hold a Lighting Library subscription WITHOUT an IES membership out of the product they pay for — `resolveTier` called them `full` while the door bounced them, two halves of the same codebase disagreeing about the same person. `ALLOW_MEMBERS_WITHOUT_INVITE="false"` restores the invite-only door and is now the kill switch for exactly that.
- **Which is why `requireCorpusAccess` exists** (`workers/session.ts`). `handleSearch` looks only for `lite`, so before the door opened, tier `none` was enforced by nothing but `decideAccess` refusing entry — a `none` request that reached search would have been served as `full`. Opening the door without this check would have handed the whole Lighting Library to all 65,945 accounts. `/api/search` requires a corpus tier and answers `403 {error:'subscription_required', tier}` without one. `/api/applications` and `/api/applications/:code` are STAFF ONLY (`requireAdminAccess`: administrator session or the staff bearer; others get 401 or `403 admin_required`), because the raw rows are the bulk access the Partner API meters (c2083e6; previously `full`). `/api/standards/:id` serves non-staff the catalogue column allowlist only, and search `debug` is honoured for staff only. A `none` visitor still reaches the app and any collection shared with them (DO52) — they just get no corpus.
- **An invitation is a grant in its own right** (migration 0012). `invited_users.tier` (`full` | `lite`) is what the row grants, independent of IES membership, Wicket roles or any subscription — that is the point of an allowlist, reaching people the directory does not know. It can only ever ADD access: `resolveTier` takes the higher of the invitation and what the person earns, so a `lite` invite cannot demote a Library subscriber. `role` now decides admin rights and nothing else. Before this, tier came from `role` via `FULL_ACCESS_INVITE_ROLES = {admin, staff, subscriber}`, which meant a plain `guest` — the schema's own default — matched no rule and resolved to `none`: invited in, shown nothing.
- **Two subscriber cohorts are still unmapped, and it is a product question for IES.** The narrower Wicket products do not grant `full`, so their holders land on `lite`: "The Illuminance Selector" (205 people) are paying for exactly the tool Lensy replaces, yet `lite` is the one tier that LOCKS Illuminance Tables; and a "Lighting Science Collection" subscriber (3) gets on `lite` precisely the collection they bought, free to every member. Nobody is harmed yet — none has activated a password. `src/lib/tiers.test.js` fails first if the mapping changes.
- The rule is a pure function (`resolveTier` in `src/lib/tiers.ts`); `resolveRequestTier` in `workers/session.ts` applies it to a request, and the bearer secret is always `full` so ingest and the verification harness see the whole corpus.
- Enforced server-side in `handleSearch`: content types are stripped (`liteContentTypes`), `includeAISummary` is forced off, version comparison is disabled, and results are restricted to the Lighting Science collection (`standards.collection` — synced from the Vitrium folder path 2026-09-11, 16 Active standards; the `LS-` series prefix remains only as the fallback for an empty column). The locked pills are signposting; this is the boundary. The tier is part of the response-cache key.

### A shared collection opens without an account (client DO52)

`GET /api/projects/shared/:token` is the one route outside the session gate, and `projects.html` carries `data-public-when-share` so the page renders for a signed-out visitor arriving on a share link. Everything else under `/api/projects` — including claiming the collection into an account — still requires a session. What a link discloses is citations, pages, Library URLs and the sender's notes; a saved item holds no excerpt text or illuminance values by construction (`src/lib/collections.js`). The shared view is read-only: the owner's share/email/export/delete actions and the editable notes are hidden (DO49).

### Section titles on body excerpts (client DO40)

Every body excerpt is headed by its section number and title, with the parent chain above it — "3.3.4 Design Guide › Transition Spaces Between Exterior and Interior Spaces › Circulation Areas" — and excerpts from the same section of the same document render as ONE card.

- A chunk's Vectorize metadata carries only its own section NUMBER, so the titles are a per-document map: `extractSectionTitles` (in `chunker.js`) builds `{ "3.3.4": "Circulation Areas" }` at ingest, the ingest stores it in `standards.sections_json` (migration 0011), and `attachSectionTitles` resolves it at query time for the standards actually in a result set — never for the whole corpus, which would be far too much to load per search.
- It runs BEFORE the AI Guide, so the model can name a chapter by its printed title without breaching the DO28 grounding rule.
- Table-of-contents pages are skipped during extraction (their entries have the same shape as headings but carry a page number), and a heading's title must open with a capital — that is what separates "3.3.4 Circulation Areas" from "300 lux at 0.76 m".
- Degrades cleanly: a standard ingested before migration 0011 prints the section number alone, exactly as before.

### LS-1 Definitions (client DO33)

The definitions are published at <https://ies.org/standards/definitions/>, a WordPress `glossary` custom post type, so `scripts/ingest-definitions.js` reads the REST collection rather than scraping the A–Z index. Each definition becomes a `definitions` row (sanitized rich text, printed IN FULL on the card, may include emphasis, inline math and figures) plus one main-index vector.

- Every Definition card is titled with the current LS-1 designation regardless of whether LS-1 itself is indexed as a PDF.
- Retrieval unions an exact/prefix term match in D1 with the semantic match, and the term match always outranks it — a search for "Color" must return the `color` definition, not whichever definition mentions colour most.
- The client expects this source to move into Vitrium as a normal PDF around late 2027. At that point the normal ingest path replaces the script; the `chunk_type=definition` and `definitions`-table contracts stay as they are.
- `img-src` in `src/frontend/_headers` allows `ies.org` so definition figures render; the HTML itself is sanitized to an allowlist server-side in `src/lib/definitions.js`.

The Cloudflare stack provides:
- **Global edge deployment** for low latency
- **Cost-effective scaling** (pay-per-use, no idle costs)
- **Integrated AI/ML** (Workers AI for embeddings, no external service needed)
- **Simplified operations** (no server management, automatic scaling)

### Partner API v1 (2026-12)

Partner API v1 is the server-to-server API that lets licensed partners query IES catalogue, outline, definitions, illuminance and passage data with a key, a licence and quotas. Its name to people is "IES Lens", and the organization is IES. It is built and ships **switched off**.

- **Mount and shape.** `/api/partner/v1/*` is routed in `src/workers/api.ts` before the CORS wrapper and returns directly, so it is terminal and CORS-free; `OPTIONS` on a known path is 405. The staff side is `/api/admin/partners*` (the Partner API tab), which works while the API is off.
- **Dark switch and deploy order.** Unless `PARTNER_API` is exactly `"on"`, every `/api/partner*` path is a 404 with no database read. Apply `migrations/0034_partner_api.sql` first (with the switch on and no migration, every well-formed key gets 503), deploy with `"off"`, set the exclusion list and alert address, then set `"on"`. Staging hostnames share the Worker and database, so `"on"` opens both.
- **Module map.** `workers/partner-api.ts` (public routes, check order); `workers/partners-admin.ts` (staff API); `lib/partner-types.ts` (scopes, presets, error codes); `lib/partner-keys.ts` (key format, hashing, `X-End-User` HMAC); `lib/partner-store.ts` (partners, keys, licence); `lib/partner-retrieval.ts` (search, relevance floors, passage rules); `lib/partner-dto.ts` (response allowlists); `lib/partner-metering.ts` (quotas, budgets, request log); `lib/partner-anomaly.ts` (alerts, daily job).
- **Non-negotiables.** Only Active standards are served; superseded editions are 410 when named and never appear in results. The deprecated index is not reachable from partner code. Partner code never calls `handleSearch`, never writes `search_log` and never uses the LUCIUS secret. Every failure closes: storage errors are 503, never "allowed". Responses are built only from DTO allowlists, so a field appears only if its DTO names it.
- **Disclosure ledger.** Before an answer is sent, each new illuminance record or passage is written to `partner_disclosures`, once per partner; known records are free and are never charged again. Running out of a disclosure budget is not an error: the item is a 200 `{"rank": n, "withheld": true}` placeholder. Running out of a request quota is a 429.
- **Tests.** `src/lib/partner-*.test.js` run the real SQL on SQLite through `src/lib/partner-test-db.js` (better-sqlite3, with migrations applied in order), not regex mocks. Tests need Node 20 or newer.
- **Pointers.** `docs/PARTNER_API_OVERVIEW.md` (what it is), `docs/PARTNER_API.md` (behaviour and errors), `docs/PARTNER_API_OPERATIONS.md` (deploy and staff procedures), `docs/partner-api-v1.openapi.yaml` (the contract).

### Member-route extraction guards (2026-12)

A subscription must not be the cheap way around the Partner API's budgets. Migration **0035**; apply it before deploying.

- **Staff only / allowlisted** (c2083e6): raw `/api/applications*` rows (`/names` excepted), the stored `standards` row, search `debug`.
- **Collections never read values back.** `projectItemForReader` (`workers/api.ts`) sends names from the snapshot only; the stored snapshot stays whole. Never select `pa.*` or a value column for a reader. Share links send named collection fields. Caps: 250 per save, 1,000 per collection, 500 collections.
- **Comma lists:** at most 8 sub-queries, results within the request's limit.
- **Picked rows** (`lib/search-pins.ts`): non-staff codes count only for a subscriber, when they are what one suggestion click sends, within 300 distinct rows per UTC day (`LENSY_DAILY_PIN_CODES`). Otherwise ignored, never refused.
- **Rate limit** per account as well as per address. **Daily report** (`lib/search-usage.ts`) of heavy accounts; `LENSY_USAGE_ALERT_EMAIL` unset means log only. It blocks nothing.
- **Still open:** subscribers have no daily cap, so ordinary search can collect the table. IES's decision; see `docs/PARTNER_API_OPERATIONS.md`, "Member-facing endpoints".
