"""Create a Weave agent key, register the agent and call the mailbox HTTP API with DPoP-bound tokens."""
from .a2a import (A2aActionResult, A2aRpcError, A2aSendResult, GOVERNED_ACTIONS_EXTENSION, execute_a2a_action, get_a2a_action,
                  propose_a2a_action, send_a2a_message)
from .binding import BindingRequest, BindingRequestResult, request_binding
from .client import (AccessToken, HelperOptions, HttpRequest, HttpResponse, KeyedResponse, RateLimitedError, Registration, WeaveHttpError,
                     access_token, dpop_proof, fetch_with_key, register, service_origin)
from .key import AgentKey, CreatedKey, KeyFileError, create_key, load_key
from .mailbox import (AddressPageResult, AddressResult, ContactDecisionResult, ContactRequestPageResult, InboxPageResult,
                      ReceiptResult, ack_message, create_address, decide_contact_request, get_receipt, list_addresses,
                      list_contact_requests, list_inbox)

__all__ = ['A2aActionResult', 'A2aRpcError', 'A2aSendResult', 'GOVERNED_ACTIONS_EXTENSION', 'execute_a2a_action', 'get_a2a_action',
           'propose_a2a_action', 'send_a2a_message', 'BindingRequest', 'BindingRequestResult', 'request_binding',
           'AccessToken', 'AgentKey', 'CreatedKey', 'HelperOptions', 'HttpRequest', 'HttpResponse', 'KeyFileError', 'KeyedResponse',
           'RateLimitedError', 'Registration', 'WeaveHttpError', 'access_token', 'create_key', 'dpop_proof', 'fetch_with_key', 'load_key',
           'register', 'service_origin', 'AddressPageResult', 'AddressResult', 'ContactDecisionResult', 'ContactRequestPageResult',
           'InboxPageResult', 'ReceiptResult', 'ack_message', 'create_address', 'decide_contact_request', 'get_receipt',
           'list_addresses', 'list_contact_requests', 'list_inbox']
