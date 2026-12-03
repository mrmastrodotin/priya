# 01 · Overview

## Core idea

Priya is not a chatbot you reset — she is a companion that accumulates a life with her owner. Most assistants forget everything the moment the chat closes. Priya's design is inverted: **the conversation is temporary, the memory is permanent.** Every chat makes the next one more personal.

- Private, local-first personal AI that lives on the owner's own laptop.
- Listens and talks back (STT + TTS); 100% local — no cloud account.
- Remembers: interests, what the owner is studying, what they're working on, what they like — and how all of that changes over time.
- One owner, one Priya.

## Growth timeline — what "growing up with the owner" means

| When | Stage | What Priya can do | Example |
|------|-------|-------------------|---------|
| Week 1 | Getting acquainted | Knows name, language, study subject, daily-routine basics. Answers are correct but generic. | "Good morning. Ready for your networking class at 10?" |
| Month 1 | Noticing patterns | Connects facts across chats: recurring topics, people mentioned, usual free times. | "You asked about subnetting twice this week — want a quick revision quiz?" |
| Month 6 | Real context | Remembers finished chapters, dropped hobbies, new goals. Stops suggesting outgrown things. | "Last month you switched from Java to Python — shall I drop the Java notes?" |
| Year 1 | Grown together | Dated, searchable history of the year — what was learned, built, cared about — in the owner's own words. | "A year ago today you built your first network switch model." |

## Memory scope — selective by design

Memory is only trustworthy if it is selective. Priya extracts six kinds of facts, scores each one, and throws the rest away.

### 👤 Profile — who the owner is
- **Store:** name, age range, city, language(s); occupation / student status; family members and close people, by name and relation.
- **Don't store:** guesses never stated by the owner; anything from a single ambiguous sentence (confidence stays low until repeated).
- Stored as: `facts.category = 'profile'`

### ⭐ Interests — what pulls their attention
- **Store:** hobbies and topics mentioned with enthusiasm; creators, teams, shows and games they follow; new interests, dated — so growth over time is visible.
- **Don't store:** topics asked about once, or for someone else; trending topics Priya herself brought up.
- Stored as: `facts.category = 'interest'`

### 📚 Studying — what they're learning right now
- **Store:** subjects and courses with current chapter/topic; concepts they found hard (subnetting, OSI layers…); exam dates and study goals they mention.
- **Don't store:** finished topics (moved to episodes as "completed", not kept as current); subjects from a one-off homework question for a friend.
- Stored as: `facts.category = 'study'`

### 🛠️ Doing — projects and current activity
- **Store:** active projects and their current step (e.g. building a Telegram Drive app, a 3D switch model); tools and stack per project; blockers they mention — asked about next time.
- **Don't store:** completed steps (summarised into an episode, not kept as "current"); other people's projects they only commented on.
- Stored as: `facts.category = 'doing'` · also written as episodes

### ❤️ Likes & dislikes — taste and preferences
- **Store:** strong likes and dislikes in the owner's own words; how they like things explained (examples first, short answers, Tenglish — Telugu–English mix…); routines — wake time, study hours, tea/coffee, breaks.
- **Don't store:** polite reactions to Priya's own suggestions ("ok nice"); preferences stated for a single occasion only.
- Stored as: `facts.category = 'like' | 'routine'`

### 🎯 Goals — where the owner is heading
- **Store:** stated goals with dates (earn ₹500–1,000/day teaching, finish networking course); milestones reached — celebrated and moved to the diary; changed goals — old one superseded, never judged.
- **Don't store:** vague wishes with no owner commitment behind them; goals belonging to friends or family.
- Stored as: `facts.category = 'goal'`

## Teaching support (Phase 4.5)

Priya is also a study companion that tutors **from memory**:

- **Teaching method** (`prompts/teaching.md`): example first, one idea at a time, every explanation ends with a check question, praise is specific.
- **`quiz me [on topic]`**: quiz mode built from the owner's known study topics and weak spots — one question per message, ✓/✗ grading with the gap explained, slow escalation, `stop quiz` for a summary.
- **Progress learning**: quiz results and mastery ("got 2/3 on subnetting", "now comfortable with /24 masks") are filed as `study` facts by the extractor — every session teaches better than the last.
- Everything stays on the owner's disk; the memory page keeps it inspectable and correctable.

## Time, reminders & documents (Phase 7)

- **Time-aware**: she knows the hour and part of day; greetings follow the rhythm of your day.
- **Reminders**: "remind me tomorrow at 6 pm to revise" — parsed in code (reliable timing), announced on time **in her voice**.
- **Document RAG**: upload a lesson (pdf/docx/pptx/txt/md) on the memory page, then say **"teach this lesson"**, **"quiz me"**, or just ask about it — answers are grounded in your document's own text.

## Self-learning (Phase 4.6)

When the owner says **`research <topic>`**, Priya searches the web (DuckDuckGo, snippets only), synthesizes a cited answer, and **files a knowledge note** locally. She recalls those notes by topic in later chats ("From your past research"). This is the one deliberate internet touch — owner-initiated only, sources always shown, notes inspectable and deletable; everything else stays fully local.

## Tools, MCP & Skills (Phase 4.7)

Priya can **act**, not just talk:

- **Tools**: `create_doc` (saves markdown to `data/exports/`) and `send_whatsapp` (CallMeBot direct, or a tap-to-send link). She invokes them herself when the owner asks for an action; the gateway executes and she continues with the result.
- **MCP**: external MCP servers (stdio, config via `MCP_SERVERS`) merge into her tool registry as `mcp.<server>.<tool>` — the expansion path for future capabilities.
- **Skills**: reusable methods in `prompts/skills/*.md` — `use skill <name>` runs one; **`learn skill <name> — <what it should do>` has Priya write a new skill file herself**. The registry grows with the owner.
