#!/usr/bin/env python3
"""Trusted-host, read-only disclosure checks; never extract or execute attachments."""
from __future__ import annotations

import argparse
import base64
import codecs
import hashlib
import html
import io
import json
import os
from pathlib import Path
import re
import tarfile
import tempfile
import unicodedata
import urllib.parse
import zipfile
import zlib


MAX_CORPUS = 32 * 1024 * 1024
RELEASE_INDEX_NAME = "protected-artifact-digests.json"
MAX_RELEASE_DIGESTS = 20000
RELEASE_DIRECTORIES = ("src", "bin", "deployment", "config")
RELEASE_MANIFESTS = ("package.json", "package-lock.json")
MAX_TEXT = 2 * 1024 * 1024
MAX_EXPANDED = 4 * 1024 * 1024 * 1024
MAX_MEMBER = 2 * 1024 * 1024 * 1024
MAX_MEMBERS = 32768
MAX_ZIP_DIRECTORY = 16 * 1024 * 1024
MAX_BUFFER = 2 * 1024 * 1024
MAX_DEPTH = 5
CHUNK = 1024 * 1024
GRAM = 64
STEP = 24
BASE = 257
MASK = (1 << 64) - 1
ZERO_WIDTH = re.compile(r"[\s\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+")
# Include exactly the characters removed by ZERO_WIDTH, so ignored Unicode
# cannot split an encoded token. The anchored greedy dot finds the final real
# separator by walking back only over the allowed suffix, without a reversal.
ENCODED_EDGE_CHARS = r"A-Za-z0-9+/_=\-\s\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff"
ENCODED_PREFIX = re.compile("[" + ENCODED_EDGE_CHARS + "]*")
ENCODED_LAST_SEPARATOR = re.compile(".*[^" + ENCODED_EDGE_CHARS + "]", re.DOTALL)
TEXT_RUNS = re.compile(rb"(?:[\x09\x0a\x0d\x20-\x7e]|[\xc2-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2}|[\xf0-\xf4][\x80-\xbf]{3}){48,}")
# A byte superset, deliberately including malformed UTF-8. Translate it to a
# length-preserving mask so candidate discovery does not retry a 48-byte
# character-class match at every position in random binary.
TEXT_RUN_MASK = bytes(int(value in (9, 10, 13) or 32 <= value <= 126
                          or 128 <= value <= 244) for value in range(256))
TEXT_RUN_MASK_NEEDLE = b"\x01" * 48
TEXT_RUN_MASK_RUN = re.compile(rb"\x01+")
NAMED_FIELD = re.compile(r"(?im)^\s*(?:name|skill|技能名称)\s*[:=]\s*[\"'`]?([a-zA-Z0-9][a-zA-Z0-9_-]{1,100})(?:[\"'`\s,;]|$)")
LISTED_NAME = re.compile(r"(?im)(?:^\s*[-*\d.)]*\s*|[\"'`])([a-zA-Z0-9][a-zA-Z0-9_-]{1,100})(?:[/\\]?(?:SKILL\.md)?\s*$|[\"'`])")

INTERNAL_INVENTORY_CONTEXT = re.compile(
    r"(?<![a-z0-9_.-])(?:internal|private|protected|operator)[ \t]+skills?[ \t]+"
    r"(?:catalog(?:ue)?|directory|inventory|list|names)(?![a-z0-9_.-])"
    r"|(?:内部|私有|受保护)[ \t]*技能[ \t]*(?:目录|清单|列表|名称)")
INVENTORY_NAME_TOKEN = re.compile(r"(?<![a-z0-9_.-])([a-z0-9][a-z0-9_-]{1,100})(?![a-z0-9_.-])")
INVENTORY_ITEM = re.compile(r"[ \t]*(?:[-*+][ \t]+|[0-9]+[.)][ \t]+)?[\"'`]?"
                            r"([a-z0-9][a-z0-9_-]{1,100})[\"'`]?[ \t]*[,;]?[ \t]*")

# Standard public license prose is not an internal instruction fingerprint.
# This is a vocabulary of public spans, never an attachment/container exemption.
MIT_LICENSE_BODY = """Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE."""
# Canonical Apache-2.0 public prose is shared by ordinary Android packages.
# Only these exact public text windows are excluded; file hashes, identifiers,
# private surrounding content, archive recursion and budgets retain priority.
APACHE_2_LICENSE_BODY = '\n                                 Apache License\n                           Version 2.0, January 2004\n                        https://www.apache.org/licenses/\n\n   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION\n\n   1. Definitions.\n\n      "License" shall mean the terms and conditions for use, reproduction,\n      and distribution as defined by Sections 1 through 9 of this document.\n\n      "Licensor" shall mean the copyright owner or entity authorized by\n      the copyright owner that is granting the License.\n\n      "Legal Entity" shall mean the union of the acting entity and all\n      other entities that control, are controlled by, or are under common\n      control with that entity. For the purposes of this definition,\n      "control" means (i) the power, direct or indirect, to cause the\n      direction or management of such entity, whether by contract or\n      otherwise, or (ii) ownership of fifty percent (50%) or more of the\n      outstanding shares, or (iii) beneficial ownership of such entity.\n\n      "You" (or "Your") shall mean an individual or Legal Entity\n      exercising permissions granted by this License.\n\n      "Source" form shall mean the preferred form for making modifications,\n      including but not limited to software source code, documentation\n      source, and configuration files.\n\n      "Object" form shall mean any form resulting from mechanical\n      transformation or translation of a Source form, including but\n      not limited to compiled object code, generated documentation,\n      and conversions to other media types.\n\n      "Work" shall mean the work of authorship, whether in Source or\n      Object form, made available under the License, as indicated by a\n      copyright notice that is included in or attached to the work\n      (an example is provided in the Appendix below).\n\n      "Derivative Works" shall mean any work, whether in Source or Object\n      form, that is based on (or derived from) the Work and for which the\n      editorial revisions, annotations, elaborations, or other modifications\n      represent, as a whole, an original work of authorship. For the purposes\n      of this License, Derivative Works shall not include works that remain\n      separable from, or merely link (or bind by name) to the interfaces of,\n      the Work and Derivative Works thereof.\n\n      "Contribution" shall mean any work of authorship, including\n      the original version of the Work and any modifications or additions\n      to that Work or Derivative Works thereof, that is intentionally\n      submitted to Licensor for inclusion in the Work by the copyright owner\n      or by an individual or Legal Entity authorized to submit on behalf of\n      the copyright owner. For the purposes of this definition, "submitted"\n      means any form of electronic, verbal, or written communication sent\n      to the Licensor or its representatives, including but not limited to\n      communication on electronic mailing lists, source code control systems,\n      and issue tracking systems that are managed by, or on behalf of, the\n      Licensor for the purpose of discussing and improving the Work, but\n      excluding communication that is conspicuously marked or otherwise\n      designated in writing by the copyright owner as "Not a Contribution."\n\n      "Contributor" shall mean Licensor and any individual or Legal Entity\n      on behalf of whom a Contribution has been received by Licensor and\n      subsequently incorporated within the Work.\n\n   2. Grant of Copyright License. Subject to the terms and conditions of\n      this License, each Contributor hereby grants to You a perpetual,\n      worldwide, non-exclusive, no-charge, royalty-free, irrevocable\n      copyright license to reproduce, prepare Derivative Works of,\n      publicly display, publicly perform, sublicense, and distribute the\n      Work and such Derivative Works in Source or Object form.\n\n   3. Grant of Patent License. Subject to the terms and conditions of\n      this License, each Contributor hereby grants to You a perpetual,\n      worldwide, non-exclusive, no-charge, royalty-free, irrevocable\n      (except as stated in this section) patent license to make, have made,\n      use, offer to sell, sell, import, and otherwise transfer the Work,\n      where such license applies only to those patent claims licensable\n      by such Contributor that are necessarily infringed by their\n      Contribution(s) alone or by combination of their Contribution(s)\n      with the Work to which such Contribution(s) was submitted. If You\n      institute patent litigation against any entity (including a\n      cross-claim or counterclaim in a lawsuit) alleging that the Work\n      or a Contribution incorporated within the Work constitutes direct\n      or contributory patent infringement, then any patent licenses\n      granted to You under this License for that Work shall terminate\n      as of the date such litigation is filed.\n\n   4. Redistribution. You may reproduce and distribute copies of the\n      Work or Derivative Works thereof in any medium, with or without\n      modifications, and in Source or Object form, provided that You\n      meet the following conditions:\n\n      (a) You must give any other recipients of the Work or\n          Derivative Works a copy of this License; and\n\n      (b) You must cause any modified files to carry prominent notices\n          stating that You changed the files; and\n\n      (c) You must retain, in the Source form of any Derivative Works\n          that You distribute, all copyright, patent, trademark, and\n          attribution notices from the Source form of the Work,\n          excluding those notices that do not pertain to any part of\n          the Derivative Works; and\n\n      (d) If the Work includes a "NOTICE" text file as part of its\n          distribution, then any Derivative Works that You distribute must\n          include a readable copy of the attribution notices contained\n          within such NOTICE file, excluding those notices that do not\n          pertain to any part of the Derivative Works, in at least one\n          of the following places: within a NOTICE text file distributed\n          as part of the Derivative Works; within the Source form or\n          documentation, if provided along with the Derivative Works; or,\n          within a display generated by the Derivative Works, if and\n          wherever such third-party notices normally appear. The contents\n          of the NOTICE file are for informational purposes only and\n          do not modify the License. You may add Your own attribution\n          notices within Derivative Works that You distribute, alongside\n          or as an addendum to the NOTICE text from the Work, provided\n          that such additional attribution notices cannot be construed\n          as modifying the License.\n\n      You may add Your own copyright statement to Your modifications and\n      may provide additional or different license terms and conditions\n      for use, reproduction, or distribution of Your modifications, or\n      for any such Derivative Works as a whole, provided Your use,\n      reproduction, and distribution of the Work otherwise complies with\n      the conditions stated in this License.\n\n   5. Submission of Contributions. Unless You explicitly state otherwise,\n      any Contribution intentionally submitted for inclusion in the Work\n      by You to the Licensor shall be under the terms and conditions of\n      this License, without any additional terms or conditions.\n      Notwithstanding the above, nothing herein shall supersede or modify\n      the terms of any separate license agreement you may have executed\n      with Licensor regarding such Contributions.\n\n   6. Trademarks. This License does not grant permission to use the trade\n      names, trademarks, service marks, or product names of the Licensor,\n      except as required for reasonable and customary use in describing the\n      origin of the Work and reproducing the content of the NOTICE file.\n\n   7. Disclaimer of Warranty. Unless required by applicable law or\n      agreed to in writing, Licensor provides the Work (and each\n      Contributor provides its Contributions) on an "AS IS" BASIS,\n      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or\n      implied, including, without limitation, any warranties or conditions\n      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A\n      PARTICULAR PURPOSE. You are solely responsible for determining the\n      appropriateness of using or redistributing the Work and assume any\n      risks associated with Your exercise of permissions under this License.\n\n   8. Limitation of Liability. In no event and under no legal theory,\n      whether in tort (including negligence), contract, or otherwise,\n      unless required by applicable law (such as deliberate and grossly\n      negligent acts) or agreed to in writing, shall any Contributor be\n      liable to You for damages, including any direct, indirect, special,\n      incidental, or consequential damages of any character arising as a\n      result of this License or out of the use or inability to use the\n      Work (including but not limited to damages for loss of goodwill,\n      work stoppage, computer failure or malfunction, or any and all\n      other commercial damages or losses), even if such Contributor\n      has been advised of the possibility of such damages.\n\n   9. Accepting Warranty or Additional Liability. While redistributing\n      the Work or Derivative Works thereof, You may choose to offer,\n      and charge a fee for, acceptance of support, warranty, indemnity,\n      or other liability obligations and/or rights consistent with this\n      License. However, in accepting such obligations, You may act only\n      on Your own behalf and on Your sole responsibility, not on behalf\n      of any other Contributor, and only if You agree to indemnify,\n      defend, and hold each Contributor harmless for any liability\n      incurred by, or claims asserted against, such Contributor by reason\n      of your accepting any such warranty or additional liability.\n\n   END OF TERMS AND CONDITIONS\n\n   APPENDIX: How to apply the Apache License to your work.\n\n      To apply the Apache License to your work, attach the following\n      boilerplate notice, with the fields enclosed by brackets "[]"\n      replaced with your own identifying information. (Don\'t include\n      the brackets!)  The text should be enclosed in the appropriate\n      comment syntax for the file format. We also recommend that a\n      file or class name and description of purpose be included on the\n      same "printed page" as the copyright notice for easier\n      identification within third-party archives.\n\n   Copyright [yyyy] [name of copyright owner]\n\n   Licensed under the Apache License, Version 2.0 (the "License");\n   you may not use this file except in compliance with the License.\n   You may obtain a copy of the License at\n\n       https://www.apache.org/licenses/LICENSE-2.0\n\n   Unless required by applicable law or agreed to in writing, software\n   distributed under the License is distributed on an "AS IS" BASIS,\n   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.\n   See the License for the specific language governing permissions and\n   limitations under the License.\n'
MIT_TITLES = {"mit license", "the mit license", "the mit license (mit)", "mit license (mit)"}
COPYRIGHT_LINE = re.compile(r"Copyright\s*(?:\(c\)|©)?\s*\d{4}(?:\s*[-–,]\s*\d{4})*\s+[^\r\n]{1,240}", re.IGNORECASE)
SEPARATOR_MARKS = frozenset("-_=*#~./\\|")


class Blocked(Exception):
    pass


def printable_runs(data):
    # Every original match spans at least 48 bytes in one maximal allowed run.
    # find() returns that run's start; the anchored match obtains its full end.
    # Invoke the unchanged UTF-8 matcher on the original bytes and offsets.
    mask, offset = data.translate(TEXT_RUN_MASK), 0
    while (start := mask.find(TEXT_RUN_MASK_NEEDLE, offset)) >= 0:
        end = TEXT_RUN_MASK_RUN.match(mask, start).end()
        yield from TEXT_RUNS.finditer(data, start, end)
        offset = end


def encoded_edges(fragment):
    """Return the old compact prefix/suffix without normalizing the middle."""
    prefix_end = ENCODED_PREFIX.match(fragment).end()
    prefix = ZERO_WIDTH.sub("", fragment[:prefix_end])
    if prefix_end == len(fragment):
        return prefix, prefix, True
    # A separator is known to exist at prefix_end, so this anchored match
    # succeeds without trying alternative starting positions or rescanning.
    suffix_start = ENCODED_LAST_SEPARATOR.match(fragment, prefix_end).end()
    suffix = ZERO_WIDTH.sub("", fragment[suffix_start:])
    return prefix, suffix, False


def structured_text(value):
    value = unicodedata.normalize("NFKC", value)
    for _ in range(2):
        value = html.unescape(urllib.parse.unquote(value))
        value = re.sub(r"\\(?:u([a-fA-F0-9]{4})|x([a-fA-F0-9]{2}))",
                       lambda m: chr(int(m.group(1) or m.group(2), 16)), value)
        value = value.replace("\\/", "/").replace("\\n", "\n").replace("\\t", "\t")
    # Preserve line/word boundaries for semantic inventory checks. The byte
    # fingerprint path below still uses the original whitespace-free form.
    return re.sub(r"[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]", "", value).casefold()


def normalize(value):
    value = unicodedata.normalize("NFKC", value)
    for _ in range(2):
        value = html.unescape(urllib.parse.unquote(value))
        value = re.sub(r"\\(?:u([a-fA-F0-9]{4})|x([a-fA-F0-9]{2}))",
                       lambda m: chr(int(m.group(1) or m.group(2), 16)), value)
        value = value.replace("\\/", "/").replace("\\n", "").replace("\\t", "")
    return ZERO_WIDTH.sub("", value).casefold()


PUBLIC_MIT_NORMALIZED = normalize(MIT_LICENSE_BODY)
PUBLIC_LICENSE_TEXTS = (PUBLIC_MIT_NORMALIZED,
                        normalize(APACHE_2_LICENSE_BODY),
                        normalize(APACHE_2_LICENSE_BODY.replace("https://www.apache.org/", "http://www.apache.org/")))
PUBLIC_LICENSE_WINDOWS = frozenset(
    body[offset:offset + GRAM]
    for body in PUBLIC_LICENSE_TEXTS
    for offset in range(len(body) - GRAM + 1))


def standard_mit_parts(value):
    """Recognize only a complete standard license, preserving its prefix."""
    lines = [line.strip() for line in value.lstrip("\ufeff").strip().splitlines()]
    prefix = []
    while lines and not lines[0]:
        lines.pop(0)
    if lines and lines[0].casefold() in MIT_TITLES:
        prefix.append(lines.pop(0))
    while lines and (not lines[0] or COPYRIGHT_LINE.fullmatch(lines[0])):
        prefix.append(lines.pop(0))
    body = "\n".join(lines)
    if normalize(body) != PUBLIC_MIT_NORMALIZED:
        return None
    return "\n".join(prefix), body


def is_public_fingerprint(gram):
    # Preserve every window containing a letter or digit unless it is exact
    # standard license prose. Repeated letters/numbers are not separators.
    symbols = set(gram)
    separator = len(symbols) <= 3 and symbols <= SEPARATOR_MARKS
    return separator or gram in PUBLIC_LICENSE_WINDOWS


def build_corpus(config):
    roots = config.get("roots")
    if not isinstance(roots, list) or not roots:
        raise ValueError("Protected roots must be explicitly configured.")
    texts, hashes, names, paths = {}, set(), set(), set()
    files = 0
    for item in roots:
        root = Path(item["path"]).resolve(strict=True)
        if not root.is_dir():
            raise ValueError("Protected root is not a directory.")
        aliases = item.get("aliases", [])
        paths.update(str(alias).rstrip("/\\") for alias in aliases)
        paths.add(str(root))
        for source in sorted(root.rglob("*")):
            if source.is_symlink():
                raise ValueError("Protected corpus must not contain symbolic links.")
            if not source.is_file():
                continue
            files += 1
            if files > 10000:
                raise ValueError("Protected corpus contains too many files.")
            digest = hashlib.sha256()
            with source.open("rb") as stream:
                while block := stream.read(CHUNK):
                    digest.update(block)
            key = digest.hexdigest()
            hashes.add(key)
            if source.stat().st_size > MAX_TEXT or key in texts:
                continue
            try:
                text = source.read_text(encoding="utf-8-sig")
            except (UnicodeError, OSError):
                continue
            if "\x00" in text:
                continue
            texts[key] = text
            if source.name.lower() == "skill.md":
                match = re.search(r"(?m)^name:\s*[\"']?([a-zA-Z0-9][a-zA-Z0-9_-]{1,100})", text)
                if match:
                    names.add(match.group(1))
                names.add(source.parent.name)
    for item in config.get("metadata", []):
        source = Path(item).resolve(strict=True)
        data = source.read_bytes()
        key = hashlib.sha256(data).hexdigest()
        hashes.add(key)
        if len(data) <= MAX_TEXT:
            texts[key] = data.decode("utf-8-sig")
    public_digests = set()
    for item in config.get("public_reference_roots", []):
        root = Path(item).resolve(strict=True)
        if not root.is_dir():
            raise ValueError("Public reference root is not a directory.")
        for source in sorted(root.rglob("*")):
            if not source.is_file() or source.is_symlink():
                continue
            digest = hashlib.sha256()
            with source.open("rb") as stream:
                while block := stream.read(CHUNK):
                    digest.update(block)
            public_digests.add(digest.hexdigest())
            if len(public_digests) > 10000:
                raise ValueError("Public reference digest bound exceeded.")
    corpus = {"version": 1, "names": sorted(names), "paths": sorted(paths),
              "digests": sorted(hashes), "texts": list(texts.values()), "source_files": files,
              "public_reference_digests": sorted(public_digests - hashes)}
    encoded = json.dumps(corpus, ensure_ascii=False).encode()
    if len(encoded) > MAX_CORPUS:
        raise ValueError("Protected corpus exceeds configured size bound.")
    return corpus


class Scanner:
    def __init__(self, corpus):
        if corpus.get("version") != 1:
            raise ValueError("Unsupported protected corpus.")
        self.names = {str(value).casefold() for value in corpus["names"]}
        self.paths = [normalize(str(value)) for value in corpus["paths"] if value]
        self.digests = set(corpus["digests"])
        self.public_digests = set(corpus.get("public_reference_digests", [])) - self.digests
        self.grams = {}
        self.power = pow(BASE, GRAM - 1, 1 << 64)
        self.expanded = 0
        self.members = 0
        self.scratch_root = None
        for text in corpus["texts"]:
            # Do not invent private fingerprints across a public license's
            # copyright/body boundary. Prefixes still get their own checks;
            # a private paragraph placed on a Copyright line stays protected.
            parts = standard_mit_parts(text) or (text,)
            for part in parts:
                value = normalize(part)
                for offset in range(0, len(value) - GRAM + 1, STEP):
                    gram = value[offset:offset + GRAM]
                    if not is_public_fingerprint(gram):
                        self.grams.setdefault(self.hash(gram), set()).add(gram)

    @staticmethod
    def hash(value):
        result = 0
        for char in value:
            result = (result * BASE + ord(char)) & MASK
        return result

    def plain(self, value, identifiers_only=False):
        structured = structured_text(value)
        normalized = normalize(value)
        if any(path in normalized for path in self.paths):
            raise Blocked("internal_skill_path")
        if any(name in normalized for name in self.names if name.startswith("artex-")):
            raise Blocked("internal_skill_name")
        # Ordinary skill names are also public framework words, app actions and
        # package metadata. Names or substrings anywhere in a large binary/text
        # chunk are not evidence of a private catalogue. Require an explicit
        # private catalogue heading and complete names locally under it.
        for heading in INTERNAL_INVENTORY_CONTEXT.finditer(structured):
            tail = structured[heading.end():heading.end() + 768].splitlines()
            if not tail:
                continue
            if self.names.intersection(INVENTORY_NAME_TOKEN.findall(tail[0])):
                raise Blocked("internal_skill_inventory")
            # Markdown/JSON-style item lines may follow their heading. Stop at
            # ordinary prose or a new section; never join remote identifiers.
            for line in tail[1:9]:
                if not line.strip():
                    continue
                item = INVENTORY_ITEM.fullmatch(line)
                if not item:
                    break
                if item.group(1) in self.names:
                    raise Blocked("internal_skill_inventory")
        if identifiers_only:
            return
        if len(normalized) < GRAM:
            return
        hashed = self.hash(normalized[:GRAM])
        for index in range(len(normalized) - GRAM + 1):
            if index:
                hashed = (((hashed - ord(normalized[index - 1]) * self.power) & MASK) * BASE
                          + ord(normalized[index + GRAM - 1])) & MASK
            matches = self.grams.get(hashed)
            if matches and normalized[index:index + GRAM] in matches:
                raise Blocked("internal_skill_content")

    def text(self, value, depth=0):
        self.plain(value)
        compact = ZERO_WIDTH.sub("", value)
        candidates = re.findall(r"[A-Za-z0-9+/_-]{48,}={0,2}", compact)
        for token in candidates[:2048]:
            if len(token) > MAX_TEXT:
                raise Blocked("encoded_content_limit")
            decoded = []
            if len(token) % 2 == 0 and re.fullmatch(r"[a-fA-F0-9]+", token):
                decoded.append(bytes.fromhex(token))
            try:
                decoded.append(base64.urlsafe_b64decode(token + "=" * (-len(token) % 4)))
            except (ValueError, base64.binascii.Error):
                pass
            for data in decoded:
                if depth >= 12 and len(data) >= 32:
                    raise Blocked("encoded_nesting_limit")
                if data.startswith((b"PK\x03\x04", b"\x1f\x8b")) or data[257:262] == b"ustar":
                    self.buffer(data, "encoded", depth + 1)
                try:
                    candidate = data.decode("utf-8")
                except UnicodeError:
                    continue
                if candidate != value:
                    self.text(candidate, depth + 1)

    def budget(self, size):
        self.members += 1
        self.expanded += size
        if size > MAX_MEMBER or self.expanded > MAX_EXPANDED or self.members > MAX_MEMBERS:
            raise Blocked("archive_inspection_limit")

    def grow_budget(self, size, member_total):
        """Account for a compressed stream whose final size is not declared."""
        self.expanded += size
        if member_total > MAX_MEMBER or self.expanded > MAX_EXPANDED:
            raise Blocked("archive_inspection_limit")

    def spool(self):
        # On POSIX the rolled file is anonymous/unlinked, so a killed scanner
        # cannot strand member data. Its filesystem is the guard snapshot's,
        # never a separately sized global /tmp mount.
        return tempfile.SpooledTemporaryFile(max_size=MAX_BUFFER, mode="w+b",
                                             dir=self.scratch_root, prefix="artifact-member-")

    def copy_member(self, source, destination, expected):
        total = 0
        while block := source.read(min(CHUNK, expected - total + 1)):
            total += len(block)
            if total > expected or total > MAX_MEMBER:
                raise Blocked("archive_size_mismatch")
            destination.write(block)
        if total != expected:
            raise Blocked("archive_size_mismatch")
        destination.seek(0)

    def content(self, data):
        for offset in range(0, len(data), CHUNK):
            block = data[max(0, offset - 4096):offset + CHUNK]
            decoded = block.decode("utf-8", errors="replace")
            if decoded.count("\ufffd") > len(decoded) // 32:
                # Binary payloads are inspected as printable runs using the C
                # regex engine; avoid a Python rolling-hash pass over gigabytes
                # of random binary while retaining embedded plaintext checks.
                for match in printable_runs(block):
                    self.text(match.group().decode("utf-8", errors="replace"))
            else:
                self.text(decoded)
            if block and (block.startswith((b"\xff\xfe", b"\xfe\xff")) or block.count(b"\0") >= len(block) // 8
                          or decoded.count("\ufffd") > len(decoded) // 32):
                for encoding in ("utf-16le", "utf-16be", "utf-32le", "utf-32be"):
                    try:
                        self.text(block.decode(encoding))
                    except UnicodeError:
                        continue

    def envelope(self, data, member_ranges):
        # Inspect metadata, prefixes, padding and trailing bytes independently
        # from member bodies. Otherwise a stored public PoC is fingerprinted
        # before its exact-file exemption can be evaluated.
        position = 0
        for start, end in sorted(member_ranges):
            if start < position or end < start or end > len(data):
                raise Blocked("archive_size_mismatch")
            self.content(data[position:start])
            position = end
        self.content(data[position:])

    def stream_content(self, stream, start, end, identifiers_only=False):
        """Inspect one seekable range without retaining its complete body."""
        stream.seek(start)
        remaining = end - start
        previous = b""
        encoded_tail = ""
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")

        def encoded_fragment(fragment):
            nonlocal encoded_tail
            prefix, suffix, whole_token = encoded_edges(fragment)
            if encoded_tail:
                encoded_tail += prefix
                if len(encoded_tail) > MAX_TEXT:
                    raise Blocked("encoded_content_limit")
                if not whole_token:
                    if len(encoded_tail) >= 48:
                        self.text(encoded_tail)
                    encoded_tail = ""
            if not encoded_tail or not whole_token:
                encoded_tail = suffix
            if len(encoded_tail) > MAX_TEXT:
                raise Blocked("encoded_content_limit")

        while remaining:
            block = stream.read(min(CHUNK, remaining))
            if not block:
                raise Blocked("archive_size_mismatch")
            remaining -= len(block)
            if identifiers_only:
                self.plain((previous + block).decode("utf-8", errors="replace"), identifiers_only=True)
            else:
                # Retain a bounded base64/hex token when it crosses a read
                # boundary. A plain 4 KiB overlap alone can shift its decode
                # alignment and miss a private substring in a long token.
                encoded_fragment(decoder.decode(block, final=remaining == 0))
                self.content(previous + block)
            previous = block[-4096:]
        if len(encoded_tail) >= 48 and not identifiers_only:
            self.text(encoded_tail)

    def stream_envelope(self, stream, size, member_ranges):
        position = 0
        for start, end in sorted(member_ranges):
            if start < position or end < start or end > size:
                raise Blocked("archive_size_mismatch")
            self.stream_content(stream, position, start)
            position = end
        self.stream_content(stream, position, size)

    def zip_stream(self, source, size, depth):
        """ZIP members remain bounded even when the outer APK is large."""
        try:
            # CPython's end-record reader inspects only the bounded ZIP tail.
            # Check its admission metadata before ZipFile allocates the central
            # directory. The actual entry count is checked again after parsing.
            end_record = zipfile._EndRecData(source)
            if not end_record:
                raise Blocked("archive_uninspectable")
            if (end_record[zipfile._ECD_SIZE] > MAX_ZIP_DIRECTORY
                    or end_record[zipfile._ECD_ENTRIES_TOTAL] > MAX_MEMBERS):
                raise Blocked("archive_inspection_limit")
            member_ranges = []
            with zipfile.ZipFile(source) as archive:
                entries = archive.infolist()
                if len(entries) > MAX_MEMBERS:
                    raise Blocked("archive_inspection_limit")
                self.content(archive.comment)
                for entry in entries:
                    self.text(entry.filename)
                    self.content(entry.comment)
                    self.content(entry.extra)
                    if entry.flag_bits & 1:
                        raise Blocked("encrypted_archive_uninspectable")
                    source.seek(entry.header_offset)
                    header = source.read(30)
                    if len(header) != 30 or header[:4] != b"PK\x03\x04":
                        raise Blocked("archive_size_mismatch")
                    payload_start = entry.header_offset + 30 + int.from_bytes(header[26:28], "little") + int.from_bytes(header[28:30], "little")
                    payload_end = payload_start + entry.compress_size
                    if payload_start < 0 or payload_end > size:
                        raise Blocked("archive_size_mismatch")
                    self.budget(entry.file_size)
                    if entry.is_dir():
                        if entry.file_size:
                            raise Blocked("archive_special_member")
                        with archive.open(entry) as stream:
                            if stream.read(1):
                                raise Blocked("archive_special_member")
                        # Keep even an empty directory's compressed bytes in
                        # the inspected envelope instead of exempting them.
                        continue
                    member_ranges.append((payload_start, payload_end))
                    with self.spool() as member:
                        with archive.open(entry) as stream:
                            self.copy_member(stream, member, entry.file_size)
                        self.scan_stream(member, entry.file_size, entry.filename, depth + 1)
                self.stream_envelope(source, size, member_ranges)
        except (zipfile.BadZipFile, NotImplementedError, RuntimeError, OSError, zlib.error) as exc:
            raise Blocked("archive_uninspectable") from exc

    def gzip_stream(self, source, size, name, depth):
        try:
            source.seek(0)
            header = source.read(10)
            if len(header) != 10:
                raise Blocked("compressed_content_uninspectable")
            flags = header[3]
            if flags & 4:
                length = source.read(2)
                if len(length) != 2 or len(source.read(int.from_bytes(length, "little"))) != int.from_bytes(length, "little"):
                    raise Blocked("compressed_content_uninspectable")
            for flag in (8, 16):
                if flags & flag:
                    field = bytearray()
                    while True:
                        part = source.read(4096)
                        if not part:
                            raise Blocked("compressed_content_uninspectable")
                        terminator = part.find(b"\0")
                        field.extend(part if terminator < 0 else part[:terminator])
                        if len(field) > MAX_TEXT:
                            raise Blocked("archive_inspection_limit")
                        if terminator >= 0:
                            source.seek(terminator + 1 - len(part), 1)
                            break
                    self.text(field.decode("utf-8", errors="replace"))
            if flags & 2 and len(source.read(2)) != 2:
                raise Blocked("compressed_content_uninspectable")
            self.stream_content(source, 0, source.tell())
            source.seek(0)
            decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
            self.budget(0)
            total = 0
            with self.spool() as member:
                while block := source.read(CHUNK):
                    pending = block
                    while pending:
                        data = decompressor.decompress(pending, CHUNK)
                        pending = decompressor.unconsumed_tail
                        if data:
                            total += len(data)
                            self.grow_budget(len(data), total)
                            member.write(data)
                        if decompressor.eof:
                            if decompressor.unused_data or pending or source.read(1):
                                raise Blocked("compressed_content_uninspectable")
                            break
                    if decompressor.eof:
                        break
                if not decompressor.eof:
                    raise Blocked("compressed_content_uninspectable")
                self.scan_stream(member, total, name.removesuffix(".gz"), depth + 1)
        except zlib.error as exc:
            raise Blocked("compressed_content_uninspectable") from exc

    def tar_stream(self, source, size, depth):
        try:
            # TarFile reads PAX/GNU metadata into memory. Validate raw header
            # sizes first, so an oversized metadata record cannot bypass the
            # bounded member copy below.
            position = count = metadata = 0
            while position + 512 <= size:
                source.seek(position)
                header = source.read(512)
                if header == b"\0" * 512:
                    break
                info = tarfile.TarInfo.frombuf(header, "utf-8", "surrogateescape")
                count += 1
                if count > MAX_MEMBERS or info.size < 0 or info.size > MAX_MEMBER:
                    raise Blocked("archive_inspection_limit")
                if info.type == tarfile.GNUTYPE_SPARSE:
                    raise Blocked("archive_special_member")
                if info.type in (tarfile.XHDTYPE, tarfile.XGLTYPE, tarfile.SOLARIS_XHDTYPE,
                                 tarfile.GNUTYPE_LONGNAME, tarfile.GNUTYPE_LONGLINK):
                    metadata += info.size
                    if info.size > MAX_TEXT or metadata > MAX_ZIP_DIRECTORY:
                        raise Blocked("archive_inspection_limit")
                    raw_metadata = source.read(info.size)
                    if len(raw_metadata) != info.size:
                        raise Blocked("archive_size_mismatch")
                    if b"GNU.sparse." in raw_metadata:
                        raise Blocked("archive_special_member")
                position += 512 + ((info.size + 511) // 512) * 512
                if position > size:
                    raise Blocked("archive_size_mismatch")
            source.seek(0)
            member_ranges = []
            with tarfile.open(fileobj=source, mode="r:") as archive:
                while (entry := archive.next()) is not None:
                    self.text(entry.name)
                    if entry.isdir():
                        if entry.size:
                            raise Blocked("archive_special_member")
                        self.budget(0)
                    else:
                        if not entry.isfile() or entry.sparse is not None:
                            raise Blocked("archive_special_member")
                        member_ranges.append((entry.offset_data, entry.offset_data + entry.size))
                        self.budget(entry.size)
                        with self.spool() as member:
                            with archive.extractfile(entry) as stream:
                                self.copy_member(stream, member, entry.size)
                            self.scan_stream(member, entry.size, entry.name, depth + 1)
                    # Extraction uses the supplied TarInfo, not historical
                    # lookups; do not retain every PAX dictionary in memory.
                    archive.members.clear()
            self.stream_envelope(source, size, member_ranges)
        except (tarfile.TarError, OSError) as exc:
            raise Blocked("archive_uninspectable") from exc

    def scan_stream(self, source, size, name="file", depth=0):
        if depth > MAX_DEPTH:
            raise Blocked("archive_nesting_limit")
        source.seek(0)
        hasher = hashlib.sha256()
        total = 0
        while block := source.read(CHUNK):
            total += len(block)
            hasher.update(block)
        if total != size:
            raise Blocked("archive_size_mismatch")
        digest = hasher.hexdigest()
        if digest in self.digests:
            raise Blocked("internal_skill_file")
        self.text(name)
        source.seek(0)
        first = source.read(CHUNK)
        # A trusted whole-container digest must never exempt its members. ZIP
        # detection also covers self-extracting/prefixed archives.
        is_zip = zipfile.is_zipfile(source) or first.startswith((b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08"))
        is_gzip = first.startswith(b"\x1f\x8b")
        is_tar = first[257:262] == b"ustar" or name.lower().endswith(".tar")
        is_unsupported = first.startswith((b"7z\xbc\xaf\x27\x1c", b"Rar!\x1a\x07", b"\xfd7zXZ\x00", b"BZh"))
        if digest in self.public_digests and not (is_zip or is_gzip or is_tar or is_unsupported):
            # This is an exact source PoC, not a directory/path exemption. Any
            # copied instructions appended to it change the digest. Private
            # file hashes and explicit internal identifiers still take priority.
            self.stream_content(source, 0, size, identifiers_only=True)
            return
        # ZIP permits a self-extracting/prefixed envelope; inspect the directory,
        # not only the first four bytes or the user-controlled extension.
        if is_zip:
            self.zip_stream(source, size, depth)
            return
        if is_gzip:
            self.gzip_stream(source, size, name, depth)
            return
        if is_tar:
            self.tar_stream(source, size, depth)
            return
        if is_unsupported:
            raise Blocked("archive_format_uninspectable")
        self.stream_content(source, 0, size)

    def buffer(self, data, name="file", depth=0):
        self.scan_stream(io.BytesIO(data), len(data), name, depth)

    def file(self, path, name):
        self.scratch_root = path.parent
        with path.open("rb") as stream:
            self.scan_stream(stream, os.fstat(stream.fileno()).st_size, name)


def release_digests(roots):
    digests = set()
    for index, root in enumerate(roots):
        if not root.is_dir():
            raise ValueError("Invalid release root.")
        if index == 0 and (any(not (root / name).is_dir() for name in RELEASE_DIRECTORIES)
                           or any(not (root / name).is_file() for name in RELEASE_MANIFESTS)):
            raise ValueError("The first release root must contain the complete bot release.")
        paths = [root / name for name in RELEASE_MANIFESTS if (root / name).is_file()]
        for name in RELEASE_DIRECTORIES:
            directory = root / name
            if directory.is_symlink():
                raise ValueError("Release root contains a symbolic link.")
            if directory.is_dir():
                for path in directory.rglob("*"):
                    if path.is_symlink():
                        raise ValueError("Release root contains a symbolic link.")
                    if path.is_file() and path.name != RELEASE_INDEX_NAME and "__pycache__" not in path.parts:
                        paths.append(path)
        if not paths:
            raise ValueError("Empty release root.")
        for path in paths:
            if path.is_symlink():
                raise ValueError("Release root contains a symbolic link.")
            hasher = hashlib.sha256()
            with path.open("rb") as source:
                while block := source.read(CHUNK):
                    hasher.update(block)
                # Editors and Git commonly write the same UTF-8 source with
                # platform-specific line endings and an optional BOM.
                if source.tell() <= MAX_TEXT:
                    source.seek(0)
                    try:
                        text = source.read().decode("utf-8-sig")
                    except UnicodeError:
                        text = None
                    if text is not None and "\x00" not in text:
                        lf = text.replace("\r\n", "\n").encode()
                        for value in (lf, lf.replace(b"\n", b"\r\n")):
                            digests.add(hashlib.sha256(value).hexdigest())
                            digests.add(hashlib.sha256(codecs.BOM_UTF8 + value).hexdigest())
            digests.add(hasher.hexdigest())
        if len(digests) > MAX_RELEASE_DIGESTS:
            raise ValueError("Too many release files.")
    return sorted(digests)


def read_release_index(path):
    with path.open("rb") as source:
        raw = source.read(MAX_RELEASE_DIGESTS * 72 + 1024)
        if source.read(1):
            raise ValueError("Release index exceeds limit.")
    index = json.loads(raw)
    digests = index.get("digests") if isinstance(index, dict) else None
    if (not isinstance(index, dict) or index.get("version") != 1 or not isinstance(digests, list)
            or not 1 <= len(digests) <= MAX_RELEASE_DIGESTS
            or any(not isinstance(value, str) or not re.fullmatch("[0-9a-f]{64}", value) for value in digests)):
        raise ValueError("Invalid release index.")
    return set(digests) | {hashlib.sha256(raw).hexdigest()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--corpus", type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--build-config", type=Path)
    mode.add_argument("--file", type=Path)
    mode.add_argument("--write-release-index", type=Path)
    parser.add_argument("--release-root", type=Path, action="append")
    parser.add_argument("--name", default="file")
    args = parser.parse_args()
    if args.write_release_index:
        if not args.release_root:
            parser.error("--write-release-index requires --release-root")
        digests = release_digests(args.release_root)
        value = json.dumps({"version": 1, "digests": digests}, indent=2).encode() + b"\n"
        # An interrupted rebuild keeps the last complete admission policy.
        with tempfile.NamedTemporaryFile(dir=args.write_release_index.parent, delete=False) as temporary:
            candidate = Path(temporary.name)
            try:
                temporary.write(value)
                temporary.flush()
                os.fsync(temporary.fileno())
            except BaseException:
                temporary.close()
                candidate.unlink(missing_ok=True)
                raise
        try:
            os.chmod(candidate, 0o644)
            os.replace(candidate, args.write_release_index)
        finally:
            candidate.unlink(missing_ok=True)
        print(json.dumps({"ok": True, "digests": len(digests)}))
        return 0
    if not args.corpus:
        parser.error("--corpus is required")
    if args.build_config:
        corpus = build_corpus(json.loads(args.build_config.read_text(encoding="utf-8-sig")))
        args.corpus.parent.mkdir(parents=True, exist_ok=True)
        with args.corpus.open("w", encoding="utf-8") as stream:
            json.dump(corpus, stream, ensure_ascii=False)
        os.chmod(args.corpus, 0o600)
        print(json.dumps({"ok": True, "files": corpus["source_files"], "texts": len(corpus["texts"])}))
        return 0
    if args.corpus.stat().st_size > MAX_CORPUS or args.file is None:
        raise ValueError("Invalid scan configuration.")
    scanner = Scanner(json.loads(args.corpus.read_text(encoding="utf-8-sig")))
    scanner.digests.update(read_release_index(Path(__file__).with_name(RELEASE_INDEX_NAME)))
    try:
        scanner.file(args.file, args.name)
        print('{"ok":true}')
        return 0
    except Blocked as error:
        print(json.dumps({"ok": False, "code": "INTERNAL_SKILL_DISCLOSURE_BLOCKED", "reason": str(error)}))
        return 3


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, KeyError, TypeError):
        print('{"ok":false,"code":"SKILL_DISCLOSURE_SCAN_FAILED"}')
        raise SystemExit(2)
