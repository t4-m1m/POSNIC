'use strict';

jest.mock('express-validator', () => {
  const chain = () => ({
    if: jest.fn().mockReturnThis(),
    trim: jest.fn().mockReturnThis(),
    notEmpty: jest.fn().mockReturnThis(),
    withMessage: jest.fn().mockReturnThis(),
    isLength: jest.fn().mockReturnThis(),
    matches: jest.fn().mockReturnThis(),
    optional: jest.fn().mockReturnThis(),
    isEmail: jest.fn().mockReturnThis(),
    isMongoId: jest.fn().mockReturnThis(),
    isArray: jest.fn().mockReturnThis(),
    isString: jest.fn().mockReturnThis(),
    not: jest.fn().mockReturnThis(),
    equals: jest.fn().mockReturnThis(),
    custom: jest.fn().mockReturnThis(),
  });
  const validationResult = jest.fn();
  return { body: jest.fn(() => chain()), query: jest.fn(() => chain()), validationResult };
});

const usersValidation = require('../../../src/middleware/users.validation');

describe('users.validation', () => {
  test('exports validation arrays', () => {
    expect(usersValidation.validateUser.length).toBeGreaterThan(0);
    expect(usersValidation.validateLogin.length).toBeGreaterThan(0);
    expect(usersValidation.validateUserProfile.length).toBeGreaterThan(0);
  });

  test('user management branch assignment can inherit the active branch when omitted', () => {
    const { body } = require('express-validator');
    const branchIdIndex = body.mock.calls.findIndex(([field]) => field === 'branch_id');
    const branchDataIndex = body.mock.calls.findIndex(([field]) => field === 'branch_data');
    expect(branchIdIndex).toBeGreaterThanOrEqual(0);
    expect(branchDataIndex).toBeGreaterThanOrEqual(0);
    expect(body.mock.results[branchIdIndex].value.optional).toHaveBeenCalledWith({ checkFalsy: true });
    expect(body.mock.results[branchDataIndex].value.optional).toHaveBeenCalledWith({ nullable: true });
  });

  test('user management password validation allows optional edits but enforces 6–20 characters when supplied', () => {
    const { body } = require('express-validator');
    const passwordValidatorIndex = body.mock.calls.findIndex(([field]) => field === 'password');
    expect(passwordValidatorIndex).toBeGreaterThanOrEqual(0);
    const passwordChain = body.mock.results[passwordValidatorIndex].value;
    expect(passwordChain.optional).toHaveBeenCalledWith({ checkFalsy: true });
    expect(passwordChain.isLength).toHaveBeenCalledWith({ min: 6, max: 20 });
  });
});
