@echo off
rem Windows shim: the POSIX fixture is a Node script without an extension, and
rem createProcess only searches PATHEXT names.
node "%~dp0codex" %*
