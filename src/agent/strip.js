'use strict';

// A stored document as an event or an API row carries it: without Mongo's `_id`. (null and undefined
// pass through.)
const strip = (doc) => {
  if (!doc) return doc;
  const { _id, ...rest } = doc;
  return rest;
};

module.exports = { strip };
