# Blocked

Nothing currently blocked. (Failures that survived 5 attempts would be appended here with what was tried and the best hypothesis.)

Historical note: an earlier backslash-escape mangling issue in patch heredocs corrupted three files once (db.py regex, States.tsx string, CSS braces); resolved by writing patch scripts via file writes instead of heredocs, and a CSS brace-balance check was added to the loop.
