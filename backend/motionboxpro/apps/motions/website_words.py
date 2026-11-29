"""
The pipeline's advice in website words (SPEC-wave2.md item 2). The pipeline is also a command-line tool, so its
messages say what to do there: "rerun with --resume", "give the clap times with --sync". A website user has
no command line; on the site the same advice points at what they can do there (render again, the settings
under "More settings" on the motion page). The pipeline and the stored log keep the original words; this runs
only where a message is shown on the site: the log panel, a failed render's details, the video check.

Each rule rewrites one piece of advice the pipeline prints (tests_words.py lists them as printed). Anything
left that still names an option (advice added to the pipeline later) loses that sentence, so no command-line
words ever reach the page.
"""
from __future__ import annotations

import re

_SETTINGS = 'under "More settings" on the motion page'

# (pattern, replacement), applied in order; the longer, more specific advice first. The loudness choices are named
# as on screen, "Quiet" and "Very quiet", without the sound: the field above them says clap or chirp
_RULES: list[tuple[re.Pattern[str], str]] = [
    # "--sync takes one clap time per video in seconds, e.g. --sync 1.25 0.80 1.10; a video player shows the time."
    (re.compile(r"--sync takes one (\w+) time per video in seconds, e\.g\. --sync[\d. ]+;\s*a video player shows the time\."),
     rf"You can type each camera's \1 time in seconds {_SETTINGS}; a video player shows the time."),
    # "--clap-threshold 0.5 accepts weaker claps."
    (re.compile(r"--clap-threshold [\d.]+ accepts weaker (\w+)\."),
     r'Choosing "Quiet" or "Very quiet" for the loudness accepts weaker \1.'),
    # "If it is faint, rerun with --clap-threshold 0.5; otherwise give the clap times with --sync."
    (re.compile(r"rerun with --clap-threshold [\d.]+"),
     rf'render again with "Quiet" or "Very quiet" chosen for the loudness {_SETTINGS}'),
    (re.compile(r"give (?:the|every video's) (\w+) times? with --sync"),
     rf"type each camera's \1 time {_SETTINGS}"),
    # "to keep yours, give every video's time with --sync"
    (re.compile(r"give every video's time with --sync"), f"type every camera's time {_SETTINGS}"),
    # "(check it, or give --sync)"
    (re.compile(r"give --sync"), f"type each camera's time {_SETTINGS}"),
    # "Run again (with --resume only the changed video is detected again)."
    (re.compile(r"\s*\(with --resume only the changed video is detected again\)"), ""),
    # "fix or leave out the failed ones and rerun with --resume.": the recordings stay locked while a render
    # exists, so leaving a video out means deleting this render first
    (re.compile(r"fix or leave out the failed ones and rerun with --resume"),
     "replace the failed videos (delete this render first: a motion with renders keeps its recordings) and render again"),
    # "...; rerun with --resume." / "then rerun with --resume." / "and rerun with --resume."
    (re.compile(r"rerun with --resume"), "render again"),
    # calibration advice: the website makes a new calibration unless an earlier one is chosen
    (re.compile(r"(?:re)?run with --recalibrate \((?:and|with) --height-m\)|add --recalibrate \((?:and|with) --height-m\)|add --recalibrate"),
     f'render again with "Make a new calibration" chosen {_SETTINGS}'),
    (re.compile(r"--height-m \(performer height in metres\) is needed to calibrate"),
     "A performer height is needed to calibrate: set the motion's performer or a height on the motion page"),
    # "Falling back to --fov 65.0 for this camera"
    (re.compile(r"--fov ([\d.]+) for this camera"),
     rf"a field of view of \1° for this camera; you can enter the camera's own {_SETTINGS}"),
    # "above --max-error 15.0"
    (re.compile(r"--max-error ([\d.]+)"), r"the \1 px limit"),
    # the server's own setting, not the user's: the clause goes with it
    (re.compile(r",? or detect fewer videos at once \(--jobs 1\)"), ""),
    (re.compile(r"\s*\(--jobs 1\)"), ""),
]

_OPTION = re.compile(r"--[a-z]")
# text in double quotes is a recording's name ("Take 2 --left" (Cam 1), rendering.path_replacements), never an option
_QUOTED = re.compile(r'"[^"]*"')


def _names_an_option(text: str) -> bool:
    return bool(_OPTION.search(_QUOTED.sub("", text)))
_SENTENCE = re.compile(r"(?<=[.;!?])\s+")


def website_words(text: str) -> str:
    """`text` with the pipeline's command-line advice rewritten for the website; lines without any left as they are."""
    if not text or not _names_an_option(text):
        return text
    lines = []
    for line in text.split("\n"):
        if _names_an_option(line):
            for pattern, replacement in _RULES:
                line = pattern.sub(replacement, line)
            if _names_an_option(line):
                # advice no rule knows: drop the sentences that still name an option
                line = " ".join(s for s in _SENTENCE.split(line) if not _names_an_option(s)).strip()
        lines.append(line)
    return "\n".join(lines)
