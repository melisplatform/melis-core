<?php

namespace MelisCore\Validator;

/**
 * @deprecated Kept for backward compatibility only.
 * Behaves exactly like MelisPasswordValidatorWithConfig; pass a 'serviceManager'
 * option to get the configured policy, translations and password history.
 */
class MelisPasswordValidator extends MelisPasswordValidatorWithConfig
{
    public function __construct($options = array())
    {
        $args = func_get_args();

        // Legacy signature: new MelisPasswordValidator($min)
        if (!is_array($options)) {
            $options = ['min' => array_shift($args)];
        }

        parent::__construct($options);
    }

    public function getMin()
    {
        return $this->options['min'];
    }

    public function setMin($min)
    {
        $this->options['min'] = max(0, (int) $min);
        return $this;
    }
}
