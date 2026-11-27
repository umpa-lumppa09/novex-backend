// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

contract DepositForwarder {
    address payable public immutable recipient;
    address public immutable token;

    error TransferFailed();

    constructor(address payable destination, address depositToken) {
        recipient = destination;
        token = depositToken;
    }

    receive() external payable {}

    function collect() external {
        (bool read, bytes memory result) = token.staticcall(
            abi.encodeWithSignature("balanceOf(address)", address(this))
        );
        if (!read || result.length != 32) revert TransferFailed();
        uint256 amount = abi.decode(result, (uint256));
        if (amount != 0) {
            (bool sent, bytes memory response) = token.call(
                abi.encodeWithSignature("transfer(address,uint256)", recipient, amount)
            );
            if (!sent || (response.length != 0 && !abi.decode(response, (bool)))) revert TransferFailed();
        }
        uint256 nativeBalance = address(this).balance;
        if (nativeBalance != 0) {
            // A recipient that rejects BNB must not prevent the USDT transfer.
            (bool sent,) = recipient.call{value: nativeBalance, gas: 30_000}("");
            if (!sent) emit NativeTransferDeferred(nativeBalance);
        }
    }

    event NativeTransferDeferred(uint256 amount);
}

contract DepositFactory {
    address public immutable admin;
    address public immutable token;
    uint256 public currentVersion;
    mapping(uint256 => address payable) public recipients;

    event RecipientChanged(uint256 indexed version, address indexed recipient);
    error InvalidRecipient();
    error Unauthorized();

    constructor(address administrator, address depositToken, address payable initialRecipient) {
        if (administrator == address(0) || depositToken.code.length == 0) revert InvalidRecipient();
        admin = administrator;
        token = depositToken;
        _addRecipient(initialRecipient);
    }

    function setRecipient(address payable recipient) external {
        if (msg.sender != admin) revert Unauthorized();
        _addRecipient(recipient);
    }

    function _addRecipient(address payable recipient) private {
        if (recipient == address(0) || recipient == address(this)) revert InvalidRecipient();
        currentVersion += 1;
        recipients[currentVersion] = recipient;
        emit RecipientChanged(currentVersion, recipient);
    }

    function addressFor(uint256 version, bytes32 invoiceSalt) public view returns (address) {
        address recipient = recipients[version];
        if (recipient == address(0)) revert InvalidRecipient();
        bytes32 codeHash = keccak256(abi.encodePacked(type(DepositForwarder).creationCode, abi.encode(recipient, token)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), keccak256(abi.encode(version, invoiceSalt)), codeHash)))));
    }

    function collect(uint256 version, bytes32 invoiceSalt) external {
        address target = addressFor(version, invoiceSalt);
        if (target.code.length == 0) {
            new DepositForwarder{salt: keccak256(abi.encode(version, invoiceSalt))}(recipients[version], token);
        }
        DepositForwarder(payable(target)).collect();
    }
}
