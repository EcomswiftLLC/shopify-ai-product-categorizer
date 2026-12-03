'use strict';

module.exports = {
  ...require('./graphql-client'),
  ...require('./products'),
  ...require('./taxonomy'),
  ...require('./ai'),
  ...require('./drafts'),
};
