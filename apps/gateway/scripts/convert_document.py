#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Convert one upload to Markdown on stdout; warnings and status go to stderr.

Exit codes: 0 converted, 1 failed, 2 MarkItDown missing, 3 no document text.
Vision output is always unverified, even when the local request succeeds.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import sys
from types import SimpleNamespace
from urllib.parse import urlsplit, urlunsplit

_PAGE_HEADER = re.compile(r"^#{0,6}\s*(?:Page|Slide)\s+\d+\s*#*\s*$", re.IGNORECASE)
_PAGE_COMMENT = re.compile(r"^<!--\s*(?:Page|Slide)\s+(?:number[:\s]*)?\d+\s*-->$", re.IGNORECASE)
_OCR_SCAFFOLD = re.compile(
    r"^\*?\[?(?:Image OCR|End OCR|No text could be extracted from this page|"
    r"Error processing page\b.*)\]?\*?$", re.IGNORECASE
)
_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
_OCR_EXTS = _IMAGE_EXTS | {".pdf", ".docx", ".pptx", ".xlsx", ".xls"}


def normalize_ollama_host(raw: str) -> str:
    value = raw.strip().rstrip("/")
    if "://" not in value:
        value = "http://" + value
    parts = urlsplit(value)
    host = (parts.hostname or "").lower()
    if host == "0.0.0.0":
        host = "127.0.0.1"
    if parts.scheme not in {"http", "https"} or host not in {"localhost", "127.0.0.1", "::1"}:
        raise ValueError("OCR requires an http(s) localhost or loopback Ollama origin")
    if parts.username or parts.password or parts.query or parts.fragment or parts.path not in {"", "/"}:
        raise ValueError("OCR origin cannot contain credentials, a path, query or fragment")
    port = parts.port or 11434
    netloc = f"[{host}]:{port}" if host == "::1" else f"{host}:{port}"
    return urlunsplit((parts.scheme, netloc, "", "", ""))


def has_document_content(text: str) -> bool:
    return any(
        any(char.isalnum() for char in line)
        and not _PAGE_HEADER.fullmatch(line)
        and not _PAGE_COMMENT.fullmatch(line)
        and not _OCR_SCAFFOLD.fullmatch(line)
        and not re.fullmatch(r"!\[[^\]]*\]\([^)]*\)", line)
        for line in (value.strip() for value in text.splitlines())
        if line
    )


class ObservedVisionClient:
    """Record client failures before the OCR plugin can silently discard them."""

    def __init__(self, client, warnings: list[str]) -> None:
        self.client = client
        self.warnings = warnings
        self.calls = 0
        self.successes = 0
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

    def __getattr__(self, name):
        return getattr(self.client, name)

    def create(self, *args, **kwargs):
        self.calls += 1
        try:
            response = self.client.chat.completions.create(*args, **kwargs)
            text = response.choices[0].message.content if response.choices else ""
            if not text or not text.strip():
                self.warnings.append("A vision OCR request returned no text; this image may have been omitted.")
            else:
                self.successes += 1
            return response
        except Exception as exc:
            self.warnings.append(f"A vision OCR request failed; an image or page may be omitted: {str(exc)[:500]}")
            raise


def report(warnings: list[str], ocr: bool, status: str, client=None) -> None:
    print("PRIYA_CONVERSION " + json.dumps({
        "warnings": list(dict.fromkeys(warnings)),
        "ocr": ocr,
        "conversionStatus": status,
        "ocrCalls": client.calls if client else 0,
        "ocrSuccesses": client.successes if client else 0,
    }, ensure_ascii=False), file=sys.stderr)


def main() -> int:
    ap = argparse.ArgumentParser(description="Convert a document to Markdown for Priya.")
    ap.add_argument("file", help="path to the document; never used as the working directory")
    ap.add_argument("--ollama-host", default=os.environ.get("OLLAMA_HOST", "http://127.0.0.1:11434"))
    ap.add_argument("--model", default=os.environ.get("OLLAMA_MODEL", ""))
    ap.add_argument("--no-ocr", action="store_true", help="extract text layers only")
    args = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

    warnings: list[str] = []
    extension = Path(args.file).suffix.lower()
    possible_ocr = not args.no_ocr and extension in _OCR_EXTS
    status = "ocr-unverified" if possible_ocr else "markitdown"
    if possible_ocr:
        warnings.extend([
            "Vision OCR is unverified and may invent or omit text. Check it against the original document.",
            "OCR conversion coverage is unverified; the converter may silently skip images or pages.",
        ])
    elif extension in _OCR_EXTS:
        warnings.append("Vision OCR is disabled; scanned pages and embedded image text may be omitted.")

    try:
        from markitdown import MarkItDown
    except ImportError:
        print("markitdown is not installed; the gateway may use its text-only fallback", file=sys.stderr)
        return 2

    llm_kwargs: dict = {}
    observed_client = None
    if possible_ocr and args.model:
        try:
            base = normalize_ollama_host(args.ollama_host)
        except ValueError as exc:
            print(f"conversion failed: {exc}", file=sys.stderr)
            return 1
        try:
            import httpx
            from openai import OpenAI
        except ImportError:
            warnings.append("Local vision client is missing; OCR was not available.")
        else:
            observed_client = ObservedVisionClient(OpenAI(
                base_url=f"{base}/v1", api_key="ollama", timeout=120.0, max_retries=0,
                http_client=httpx.Client(follow_redirects=False, trust_env=False),
            ), warnings)
            llm_kwargs = {
                "llm_client": observed_client,
                "llm_model": args.model,
                "llm_prompt": (
                    "Extract ONLY the exact text visible in this image, preserving "
                    "reading order and line breaks. Output no commentary or description."
                ),
            }
    elif possible_ocr:
        warnings.append("No local vision model was configured; OCR was not available.")

    try:
        md = MarkItDown(**llm_kwargs)
        try:
            from markitdown_ocr import register_converters
        except ImportError:
            warnings.append("markitdown-ocr is missing; scanned pages and office image text may be omitted.")
        else:
            register_converters(md, **llm_kwargs)
        result = md.convert(str(Path(args.file).resolve()))
    except Exception as exc:
        report(warnings, possible_ocr, "failed", observed_client)
        print(f"conversion failed: {exc}", file=sys.stderr)
        return 1
    finally:
        if observed_client:
            observed_client.client.close()

    text = (result.markdown if result is not None else "") or ""
    if re.search(r"\[Error processing page\b|\[No text could be extracted", text, re.IGNORECASE):
        warnings.append("The converter reported missing page text; conversion is incomplete.")
    if not has_document_content(text) or (
        extension in _IMAGE_EXTS and (not observed_client or observed_client.successes == 0)
    ):
        report(warnings, possible_ocr, "empty", observed_client)
        print("no extractable text; page scaffolding and image metadata alone are not document text", file=sys.stderr)
        return 3
    report(warnings, possible_ocr, status, observed_client)
    print(text, end="")
    return 0


if __name__ == "__main__":
    sys.exit(main())
