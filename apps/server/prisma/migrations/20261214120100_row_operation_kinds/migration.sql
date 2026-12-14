-- Row inserts and deletes join the operation log.
ALTER TYPE "operation_kind" ADD VALUE 'insertRow';
ALTER TYPE "operation_kind" ADD VALUE 'deleteRow';
