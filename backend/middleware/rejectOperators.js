// MongoDB operators ($ne, $gt, ...) must never come from the client, otherwise
// {"_id": {"$ne": null}} matches documents the caller was not meant to reach.
const hasOperator = (value) => {
    if (value === null || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, child]) => key.startsWith('$') || hasOperator(child));
}

// Cookies are checked too: cookie-parser turns "j:{...}" cookies into objects.
export const rejectOperators = (req, res, next) => {
    if (hasOperator(req.body) || hasOperator(req.query) || hasOperator(req.cookies)) {
        return res.status(400).json({message: 'Invalid request'});
    }
    next();
}
